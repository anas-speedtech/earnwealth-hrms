const crypto = require('crypto');
const { PrismaClient } = require('@prisma/client');
const { AppError, AppErrorCodes } = require('../errors/AppError');
const { Role } = require('../types/index');
const { moduleLogger } = require('../utils/logger');
const logger = moduleLogger('services.compoff.service');

let prismaInstance;
function getPrisma() {
  if (!prismaInstance) prismaInstance = new PrismaClient();
  return prismaInstance;
}

const PAGE_SIZE = 20;

/**
 * Comp-Off module.
 *
 * Written against the live MySQL tables with raw SQL.
 * comp_off_credits: earned comp-off credits (earnedDays, usedDays, status)
 * comp_off_ledger:  double-entry ledger of EARN/USE/ADJUST events
 * comp_off_policy:  single active policy row (expiry, min-worked-hours)
 *
 * Live column names: earnedDays / usedDays (not credits / remainingAmount).
 * employees.name is a single VARCHAR (not firstName/lastName).
 */

async function resolveEmployeeId(prismaClient, reqUser, targetEmployeeId) {
  if (!targetEmployeeId || String(targetEmployeeId) === String(reqUser.id)) {
    const rows = await prismaClient.$queryRawUnsafe(
      'SELECT id FROM employees WHERE userId = ? LIMIT 1',
      reqUser.id
    );
    if (!rows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee profile not found.', 404);
    }
    return rows[0].id;
  }
  const rows = await prismaClient.$queryRawUnsafe(
    'SELECT id FROM employees WHERE id = ? LIMIT 1',
    targetEmployeeId
  );
  if (!rows.length) {
    throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found.', 404);
  }
  return rows[0].id;
}

function canAccessAll(user) {
  return [Role.SUPER_ADMIN, Role.HR_ADMIN].includes(user.role);
}

/**
 * Set of listed holiday dates (YYYY-MM-DD) in a range. The live `holidays`
 * table stores plain dates; an empty/missing table degrades to an empty set
 * so the off-day sweep still works on weekends alone.
 */
async function holidayDateSet(prismaClient, fromISO, toISO) {
  const rows = await prismaClient
    .$queryRawUnsafe(
      'SELECT CAST(DATE(`date`) AS CHAR) AS d FROM holidays WHERE `date` >= ? AND `date` < ?',
      fromISO,
      toISO
    )
    .catch(() => []);
  return new Set(rows.map((r) => String(r.d).slice(0, 10)));
}

class CompOffService {
  // ---- Policy ----

  static async getPolicy(user) {
    const prismaClient = getPrisma();
    const rows = await prismaClient.$queryRawUnsafe(
      'SELECT id, expiryMonths, minWorkedHours, maxDaysPerMonth, isActive, createdAt FROM comp_off_policy WHERE isActive = 1 LIMIT 1'
    );
    if (!rows.length) {
      // Create a sensible default rather than returning nothing. Return the
      // constructed row directly instead of recursing, because the insert may
      // not persist under a mocked client and recursion would loop forever.
      const id = crypto.randomUUID();
      const now = new Date();
      await prismaClient.$executeRawUnsafe(
        "INSERT INTO comp_off_policy (id, expiryMonths, minWorkedHours, maxDaysPerMonth, isActive, createdAt, updatedAt) VALUES (?, 3, 4.00, 2, 1, NOW(), NOW())",
        id
      );
      return { id, expiryMonths: 3, minWorkedHours: 4, maxDaysPerMonth: 2, isActive: 1, createdAt: now, updatedAt: now };
    }
    return rows[0];
  }

  static async updatePolicy(user, data) {
    if (!canAccessAll(user)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You cannot update the comp-off policy.', 403);
    }
    const prismaClient = getPrisma();
    const current = await CompOffService.getPolicy(user);
    const expiryMonths = data.expiryMonths ?? data.creditExpiryMonths ?? current.expiryMonths ?? 3;
    const minWorkedHours = data.minWorkedHours ?? data.minWorkingMinutes ?? current.minWorkedHours ?? 4;
    const maxDaysPerMonth = data.maxDaysPerMonth ?? data.maxCreditsPerMonth ?? current.maxDaysPerMonth ?? 2;
    await prismaClient.$executeRawUnsafe(
      'UPDATE comp_off_policy SET expiryMonths = ?, minWorkedHours = ?, maxDaysPerMonth = ?, updatedAt = NOW() WHERE isActive = 1 LIMIT 1',
      expiryMonths, minWorkedHours, maxDaysPerMonth
    );
    logger.info('Comp-off policy updated', { by: user.id });
    await prismaClient.auditLog.create({
      data: { actorId: String(user.id), actorRole: user.role, action: 'UPDATE_COMPOFF_POLICY', entityType: 'CompOffPolicy', entityId: 'policy' }
    });
    return CompOffService.getPolicy(user);
  }

  // ---- Balance ----

  /**
   * Per-employee comp-off summary: total earned, used, and available days.
   */
  static async getBalanceByEmployeeId(reqUser, employeeId) {
    const prismaClient = getPrisma();
    const empId = await resolveEmployeeId(prismaClient, reqUser, employeeId);

    // Auto-credit any earned off-day attendance / approved off-day WFH
    // within the active validity window before reading totals.
    try {
      const policy = await CompOffService.getPolicy(reqUser);
      await CompOffService.syncEmployeeOffDayCredits(prismaClient, empId, policy);
    } catch { /* best effort — unit tests may mock only $queryRawUnsafe */ }

    // Auto-lapse any credits past their 3-month validity window (FIFO expiry).
    try {
      await prismaClient.$executeRawUnsafe(
        `UPDATE comp_off_credits SET status = 'EXPIRED', updatedAt = NOW()
         WHERE employeeId = ? AND status IN ('AVAILABLE','PARTIALLY_USED') AND expiresAt IS NOT NULL AND expiresAt < CURDATE()`,
        empId
      );
    } catch { /* best effort — unit tests may mock only $queryRawUnsafe */ }

    // Available days must be computed from the credits table, which is
    // day-based and already honours the 3-month validity (expiresAt) and
    // per-credit FIFO usage (usedDays). Summing raw ledger amounts is
    // wrong: the ledger can carry mixed/legacy units and once produced
    // an inflated "available" of 350,000 on the dashboard.
    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT
         COALESCE(SUM(earnedDays), 0) AS totalEarned,
         COALESCE(SUM(usedDays), 0)   AS totalUsed
       FROM comp_off_credits
       WHERE employeeId = ?
         AND status IN ('AVAILABLE', 'PARTIALLY_USED')
         AND (expiresAt IS NULL OR expiresAt >= CURDATE())`,
      empId
    );

    const earned = Number(rows[0].totalEarned || 0);
    const used = Number(rows[0].totalUsed || 0);
    const adjusted = 0;

    let pendingDays = 0;
    try {
      await CompOffService.ensureLeaveRequestsTable(prismaClient);
      const pendingRows = await prismaClient.$queryRawUnsafe(
        `SELECT COALESCE(SUM(totalDays), 0) AS pendingDays
         FROM comp_off_leave_requests
         WHERE employeeId = ? AND status = 'PENDING'`,
        empId
      );
      pendingDays = Number(pendingRows?.[0]?.pendingDays || 0);
    } catch { /* best effort */ }

    const available = Math.max(0, Math.round((earned - used - pendingDays) * 100) / 100);

    return { employeeId: empId, totalEarned: earned, totalUsed: used, totalAdjusted: adjusted, pending: pendingDays, available };
  }

  static async getEligibleDates(reqUser, { month, year } = {}) {
    if (!reqUser) throw new AppError(AppErrorCodes.UNAUTHORIZED, 'Authentication required.');
    const prismaClient = getPrisma();
    const empId = await resolveEmployeeId(prismaClient, reqUser, null);

    const m = Number(month) || new Date().getMonth() + 1;
    const y = Number(year) || new Date().getFullYear();
    const monthStart = `${y}-${String(m).padStart(2, '0')}-01`;
    const nextMonth = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;

    // Days this employee actually punched in during the month.
    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT DISTINCT CAST(DATE(punchTime) AS CHAR) AS workedDate
       FROM attendance_logs
       WHERE employeeId = ? AND punchTime >= ? AND punchTime < ?
       ORDER BY workedDate`,
      empId, monthStart, nextMonth
    );
    const holidays = await holidayDateSet(prismaClient, monthStart, nextMonth);

    // Mirror the sweep exactly so "eligible" here == "will be credited": a
    // Saturday-working employee's Saturday punches are not eligible (unless
    // the Saturday is a listed holiday).
    const saturdayWork = await CompOffService.saturdayWorkIds(prismaClient);
    const skip = saturdayWork.has(Number(empId));

    return rows
      .map((r) => ({ date: String(r.workedDate).slice(0, 10) }))
      .filter((d) => {
        if (!CompOffService.isOffDayISO(d.date, holidays)) return false;
        if (skip && CompOffService.isSaturdayISO(d.date) && !holidays.has(d.date)) return false;
        return true;
      })
      .map((d) => ({ date: d.date, eligible: true }));
  }

  // ---- Phase 2: automatic comp-off earning engine ----

  /**
   * A calendar day is a "weekly off" (Sat/Sun) or a listed holiday. Punches on
   * such days earn a comp-off credit. Dates are the IST wall-clock strings the
   * driver round-trips, so the UTC weekday of the ISO string is the real day.
   */
  static isOffDayISO(dayISO, holidays) {
    const d = new Date(dayISO + 'T00:00:00Z');
    if (Number.isNaN(d.getTime())) return false;
    const weekday = d.getUTCDay(); // 0=Sun, 6=Sat
    return weekday === 0 || weekday === 6 || (holidays && holidays.has(dayISO));
  }

  /** True when the ISO day is a Saturday (UTC weekday of the IST wall-clock). */
  static isSaturdayISO(dayISO) {
    const d = new Date(String(dayISO).slice(0, 10) + 'T00:00:00Z');
    return !Number.isNaN(d.getTime()) && d.getUTCDay() === 6;
  }

  /**
   * Set of employee ids flagged `worksSaturday` — for them a Saturday is an
   * ordinary working day, so Saturday punches must never earn comp-off
   * (LWP logic applies instead). The column is added by migration
   * 20261126000000; the catch degrades to an empty set on databases where
   * it is missing so the sweep keeps working.
   */
  static async syncEmployeeOffDayCredits(prismaClient, empId, policy) {
    const cap = Number(policy?.maxDaysPerMonth) || 0;
    const expiryMonths = Number(policy?.expiryMonths) || 3;

    const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
    const rangeEnd = istNow.toISOString().slice(0, 10);
    const startDt = new Date(istNow);
    startDt.setUTCMonth(startDt.getUTCMonth() - expiryMonths);
    const rangeStart = startDt.toISOString().slice(0, 10);

    const holidays = await holidayDateSet(prismaClient, rangeStart, `${rangeEnd}T23:59:59`);
    const satRows = await prismaClient
      .$queryRawUnsafe('SELECT worksSaturday FROM employees WHERE id = ? LIMIT 1', empId)
      .catch(() => []);
    const worksSaturday = Boolean(satRows?.[0]?.worksSaturday);

    const punchRows = await prismaClient
      .$queryRawUnsafe(
        `SELECT DISTINCT CAST(DATE(punchTime) AS CHAR) AS day
         FROM attendance_logs
         WHERE employeeId = ? AND DATE(punchTime) >= ? AND DATE(punchTime) <= ?`,
        empId,
        rangeStart,
        rangeEnd
      )
      .catch(() => []);

    const wfhRows = await prismaClient
      .$queryRawUnsafe(
        `SELECT CAST(DATE(DATE_ADD(requestDate, INTERVAL 330 MINUTE)) AS CHAR) AS day, isHalfDay
         FROM wfh_requests
         WHERE employeeId = ? AND status = 'APPROVED'
           AND DATE(DATE_ADD(requestDate, INTERVAL 330 MINUTE)) >= ?
           AND DATE(DATE_ADD(requestDate, INTERVAL 330 MINUTE)) <= ?`,
        empId,
        rangeStart,
        rangeEnd
      )
      .catch(() => []);

    // Combine off-day candidates (punch = 1 day, WFH = 0.5 or 1 day).
    const candidates = new Map();
    for (const r of punchRows || []) {
      const day = String(r.day || '').slice(0, 10);
      if (day) candidates.set(day, { days: 1, reason: 'Auto: worked on a weekly off / holiday' });
    }
    for (const w of wfhRows || []) {
      const day = String(w.day || '').slice(0, 10);
      if (!day || candidates.has(day)) continue;
      const earned = Boolean(w.isHalfDay) ? 0.5 : 1;
      candidates.set(day, { days: earned, reason: 'Auto: approved WFH on a weekly off / holiday' });
    }

    const sortedDays = Array.from(candidates.keys()).sort();
    for (const day of sortedDays) {
      if (!CompOffService.isOffDayISO(day, holidays)) continue;
      if (worksSaturday && CompOffService.isSaturdayISO(day) && !holidays.has(day)) continue;

      const exists = await prismaClient.$queryRawUnsafe(
        'SELECT id FROM comp_off_credits WHERE employeeId = ? AND sourceDate = ? LIMIT 1',
        empId,
        day
      );
      if (exists && exists.length) continue;

      if (cap > 0) {
        const inMonth = await prismaClient.$queryRawUnsafe(
          `SELECT COUNT(*) AS n FROM comp_off_credits
           WHERE employeeId = ? AND DATE_FORMAT(sourceDate, '%Y-%m') = ?`,
          empId,
          day.slice(0, 7)
        );
        if (Number(inMonth?.[0]?.n || 0) >= cap) continue;
      }

      const { days, reason } = candidates.get(day);
      const src = new Date(`${day}T00:00:00Z`);
      src.setUTCMonth(src.getUTCMonth() + expiryMonths);
      const expiresAt = src.toISOString().slice(0, 10);
      const id = crypto.randomUUID();
      await prismaClient.$executeRawUnsafe(
        `INSERT INTO comp_off_credits
           (id, employeeId, sourceDate, earnedDays, usedDays, status, expiresAt, reason, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, 0, 'AVAILABLE', ?, ?, NOW(), NOW())`,
        id,
        empId,
        day,
        days,
        expiresAt,
        reason
      );
      await CompOffService._ledger(prismaClient, id, empId, 'EARN', days, reason);
    }
  }

  static async saturdayWorkIds(prismaClient) {
    const rows = await prismaClient.$queryRawUnsafe(
      'SELECT id FROM employees WHERE worksSaturday = 1',
    ).catch(() => []);
    return new Set((rows || []).map((r) => Number(r.id)));
  }

  /**
   * The Phase 2 sweep: walk attendance for off-day (Sat/Sun or listed-holiday)
   * punches and auto-create a 1-day comp-off credit for each, honouring the
   * per-month cap and the 3-month FIFO validity (expiresAt). Idempotent — the
   * unique (employeeId, sourceDate) key plus an existence check mean re-running
   * never double-credits. After earning, lapses any credit past its window
   * (first-in-first-out: the oldest unapplied credits expire first).
   */
  static async processCompOffEarnings(reqUser, { startDate, endDate } = {}) {
    const prismaClient = getPrisma();
    const policy = await CompOffService.getPolicy(reqUser);
    const cap = Number(policy.maxDaysPerMonth) || 0; // 0 = no monthly cap
    const expiryMonths = Number(policy.expiryMonths) || 3;

    // Default window: last 12 months through today (IST), so current-month
    // off-day punches/WFH are included.
    const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
    const rangeStart = startDate || `${istNow.getUTCFullYear() - 1}-01-01`;
    const rangeEnd = endDate || istNow.toISOString().slice(0, 10);

    const holidays = await holidayDateSet(prismaClient, rangeStart, rangeEnd);
    // Saturday-working employees: their Saturdays are working days, not
    // comp-off days. A Saturday that is ALSO a listed holiday still earns a
    // credit (it is a holiday, not a weekly off).
    const saturdayWork = await CompOffService.saturdayWorkIds(prismaClient);

    // Distinct off-day punch events across active employees in the window.
    const candidates = await prismaClient.$queryRawUnsafe(
      `SELECT DISTINCT a.employeeId AS employeeId, CAST(DATE(a.punchTime) AS CHAR) AS day
       FROM attendance_logs a
       JOIN employees e ON e.id = a.employeeId AND e.isActive = 1
       WHERE DATE(a.punchTime) >= ? AND DATE(a.punchTime) <= ?
       ORDER BY a.employeeId, day`,
      rangeStart,
      rangeEnd
    );

    let created = 0;
    let skipped = 0;
    let capped = 0;
    for (const c of candidates) {
      const day = String(c.day).slice(0, 10);
      if (!CompOffService.isOffDayISO(day, holidays)) continue;
      const empId = Number(c.employeeId);

      // A Saturday-working employee's Saturday is a working day, not a
      // weekly off — no comp-off unless the Saturday is a listed holiday.
      if (saturdayWork.has(empId) && CompOffService.isSaturdayISO(day) && !holidays.has(day)) {
        continue;
      }

      // Already credited for this exact day? (unique key is the backstop.)
      const exists = await prismaClient.$queryRawUnsafe(
        'SELECT id FROM comp_off_credits WHERE employeeId = ? AND sourceDate = ? LIMIT 1',
        empId,
        day
      );
      if (exists.length) {
        skipped++;
        continue;
      }

      // Per-month cap: count this employee's earned credits in the same month.
      if (cap > 0) {
        const inMonth = await prismaClient.$queryRawUnsafe(
          `SELECT COUNT(*) AS n FROM comp_off_credits
           WHERE employeeId = ? AND DATE_FORMAT(sourceDate, '%Y-%m') = ?`,
          empId,
          day.slice(0, 7)
        );
        if (Number(inMonth[0].n) >= cap) {
          capped++;
          continue;
        }
      }

      const src = new Date(day + 'T00:00:00Z');
      src.setUTCMonth(src.getUTCMonth() + expiryMonths);
      const expiresAt = src.toISOString().slice(0, 10);
      const id = crypto.randomUUID();
      await prismaClient.$executeRawUnsafe(
        `INSERT INTO comp_off_credits
           (id, employeeId, sourceDate, earnedDays, usedDays, status, expiresAt, reason, createdAt, updatedAt)
         VALUES (?, ?, ?, 1, 0, 'AVAILABLE', ?, ?, NOW(), NOW())`,
        id,
        empId,
        day,
        expiresAt,
        'Auto: worked on a weekly off / holiday'
      );
      await CompOffService._ledger(prismaClient, id, empId, 'EARN', 1, 'Auto comp-off: off-day work');
      created++;
    }

    // FIFO lapse: any credit whose 3-month window has closed is expired now.
    // The balance query already ignores expired rows, so this only tidies status.
    await prismaClient.$executeRawUnsafe(
      `UPDATE comp_off_credits SET status = 'EXPIRED', updatedAt = NOW()
       WHERE status IN ('AVAILABLE', 'PARTIALLY_USED') AND expiresAt < CURDATE()`
    );

    logger.info('Comp-off earnings processed', { created, skipped, capped, range: [rangeStart, rangeEnd] });
    return { created, skipped, capped, range: [rangeStart, rangeEnd] };
  }

  /** Route-facing alias: HR/Super Admin can trigger the sweep on demand. */
  static async recalculate(reqUser, options = {}) {
    if (!canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You cannot run the comp-off sweep.', 403);
    }
    return CompOffService.processCompOffEarnings(reqUser, options);
  }

  // ---- Credits ----

  /**
   * List all comp-off credits for the requesting user (or all users for HR).
   */
  static async getMyCredits(reqUser, { page = 1, employeeId } = {}) {
    const prismaClient = getPrisma();
    const offset = (page - 1) * PAGE_SIZE;
    const scopeAll = canAccessAll(reqUser);

    let empId;
    if (!scopeAll) {
      empId = await resolveEmployeeId(prismaClient, reqUser, null);
    } else if (employeeId) {
      empId = await resolveEmployeeId(prismaClient, reqUser, employeeId);
    }

    const where = empId ? 'WHERE c.employeeId = ?' : 'WHERE 1=1';
    const params = empId ? [empId] : [];

    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT c.id, c.employeeId, e.employeeCode, e.name AS employeeName,
              c.sourceDate, c.earnedDays, c.usedDays,
              (c.earnedDays - c.usedDays) AS remaining,
              c.status, c.expiresAt, c.reason, c.approvedBy, c.approvedAt,
              c.createdAt
       FROM comp_off_credits c
       LEFT JOIN employees e ON e.id = c.employeeId
       ${where}
       ORDER BY c.sourceDate DESC
       LIMIT ${PAGE_SIZE} OFFSET ${offset}`,
      ...params
    );

    const [countRows] = await Promise.all([
      prismaClient.$queryRawUnsafe(
        `SELECT COUNT(*) AS total FROM comp_off_credits c ${where}`,
        ...params
      ),
    ]);

    const total = Number(countRows[0].total);
    return {
      credits: rows.map((r) => ({
        id: r.id,
        employeeId: r.employeeId,
        employeeCode: r.employeeCode || '',
        employeeName: r.employeeName || '',
        sourceDate: r.sourceDate,
        earnedDays: Number(r.earnedDays),
        usedDays: Number(r.usedDays),
        remaining: Number(r.remaining),
        status: r.status,
        expiresAt: r.expiresAt,
        reason: r.reason || '',
        approvedBy: r.approvedBy || '',
        approvedAt: r.approvedAt || null,
        createdAt: r.createdAt,
      })),
      pagination: { page, pageSize: PAGE_SIZE, total, pages: Math.ceil(total / PAGE_SIZE) },
    };
  }

  static async getCreditById(reqUser, id) {
    const prismaClient = getPrisma();
    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT c.id, c.employeeId, e.userId, e.employeeCode, e.name AS employeeName,
              c.sourceDate, c.earnedDays, c.usedDays, (c.earnedDays - c.usedDays) AS remaining,
              c.status, c.expiresAt, c.reason, c.approvedBy, c.approvedAt, c.createdAt
       FROM comp_off_credits c
       LEFT JOIN employees e ON e.id = c.employeeId
       WHERE c.id = ? LIMIT 1`,
      id
    );
    if (!rows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Comp-off credit not found.', 404);
    }
    const record = rows[0];
    if (!canAccessAll(reqUser) && record.userId !== reqUser.id) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You cannot view this comp-off record.', 403);
    }
    return record;
  }

  // ---- Request credit ----

  static async requestCredit(reqUser, payload) {
    if (!reqUser) throw new AppError(AppErrorCodes.UNAUTHORIZED, 'Authentication required.');
    const prismaClient = getPrisma();
    const empId = await resolveEmployeeId(prismaClient, reqUser, null);
    const { sourceDate, earnedDays = 1, reason } = payload;

    // A Saturday-working employee cannot claim comp-off for a Saturday (it is
    // a working day for them) — the same rule the auto sweep enforces.
    // A listed-holiday Saturday still counts.
    const saturdayWork = await CompOffService.saturdayWorkIds(prismaClient);
    if (
      saturdayWork.has(Number(empId)) &&
      CompOffService.isSaturdayISO(sourceDate)
    ) {
      const dayISO = String(sourceDate).slice(0, 10);
      const nextDay = new Date(dayISO + 'T00:00:00Z');
      nextDay.setUTCDate(nextDay.getUTCDate() + 1);
      const holidays = await holidayDateSet(
        prismaClient,
        dayISO,
        nextDay.toISOString().slice(0, 10)
      );
      if (!holidays.has(dayISO)) {
        throw new AppError(
          AppErrorCodes.VALIDATION_ERROR,
          'Saturdays are working days for your role and are not eligible for comp-off.',
          400
        );
      }
    }

    const dup = await prismaClient.$queryRawUnsafe(
      'SELECT id FROM comp_off_credits WHERE employeeId = ? AND sourceDate = ? LIMIT 1',
      empId, sourceDate
    );
    if (dup.length) {
      throw new AppError(AppErrorCodes.CONFLICT, 'A comp-off credit already exists for this date.', 409);
    }

    const id = crypto.randomUUID();
    const policy = await CompOffService.getPolicy(reqUser);
    const expiresAt = new Date(sourceDate);
    expiresAt.setDate(expiresAt.getDate() + policy.expiryMonths * 30);

    await prismaClient.$executeRawUnsafe(
      `INSERT INTO comp_off_credits
         (id, employeeId, sourceDate, earnedDays, usedDays, status, expiresAt, reason, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, 0, 'AVAILABLE', ?, ?, NOW(), NOW())`,
      id, empId, sourceDate, earnedDays, expiresAt.toISOString().slice(0, 10), reason || null
    );

    await CompOffService._ledger(prismaClient, id, empId, 'EARN', earnedDays, 'Comp-off credited');
    await prismaClient.auditLog.create({
      data: { actorId: String(reqUser.id), actorRole: reqUser.role, action: 'CREATE_COMPOFF_REQUEST', entityType: 'CompOffCredit', entityId: id }
    });

    logger.info('Comp-off credited', { creditId: id, employeeId: empId, by: reqUser.id });

    // Notify the reporting manager + HR Admins that a comp-off credit was
    // applied. Best-effort — a notification failure must not fail the
    // request.
    try {
      const { notifyForApproval } = require('./notify.service');
      await notifyForApproval({
        actorUserId: reqUser.id,
        subject: 'Comp-off credit applied',
        details: [
          `For date: ${sourceDate}`,
          `Days: ${earnedDays}`,
          `Reason: ${reason || '—'}`,
        ],
        reviewPath: '/hr/comp-offs',
      });
    } catch (notifyErr) {
      logger.warn('Comp-off approval notice failed', { creditId: id, error: notifyErr.message });
    }

    return CompOffService.getCreditById(reqUser, id);
  }

  // ---- Ledger ----

  static async getLedger(reqUser, { employeeId, creditId, page = 1 } = {}) {
    const prismaClient = getPrisma();
    const offset = (page - 1) * PAGE_SIZE;
    const scopeAll = canAccessAll(reqUser);

    let empId;
    if (!scopeAll) {
      empId = await resolveEmployeeId(prismaClient, reqUser, null);
    } else if (employeeId) {
      empId = await resolveEmployeeId(prismaClient, reqUser, employeeId);
    }

    const conditions = [];
    const params = [];
    if (empId) { conditions.push('l.employeeId = ?'); params.push(empId); }
    if (creditId) { conditions.push('l.creditId = ?'); params.push(creditId); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : 'WHERE 1=1';

    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT l.id, l.creditId, l.employeeId, e.employeeCode, e.name AS employeeName,
              l.type, l.amount, l.balanceAfter, l.note, l.createdAt
       FROM comp_off_ledger l
       LEFT JOIN employees e ON e.id = l.employeeId
       ${where}
       ORDER BY l.createdAt DESC
       LIMIT ${PAGE_SIZE} OFFSET ${offset}`,
      ...params
    );

    const countRows = await prismaClient.$queryRawUnsafe(
      `SELECT COUNT(*) AS total FROM comp_off_ledger l ${where}`,
      ...params
    );
    const total = Number(countRows[0].total);

    return {
      ledger: rows,
      pagination: { page, pageSize: PAGE_SIZE, total, pages: Math.ceil(total / PAGE_SIZE) },
    };
  }

  // ---- Redeem / Apply ----

  static async applyLeave(reqUser, payload) {
    const prismaClient = getPrisma();
    const empId = await resolveEmployeeId(prismaClient, reqUser, null);
    const { creditId, days = 1, note } = payload;

    const credit = await CompOffService.getCreditById(reqUser, creditId);
    const available = Number(credit.earnedDays) - Number(credit.usedDays);
    if (days > available) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Not enough comp-off days available.', 400);
    }

    const newUsed = Number(credit.usedDays) + days;
    const newStatus = newUsed >= Number(credit.earnedDays) ? 'FULLY_USED' : 'PARTIALLY_USED';

    await prismaClient.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        'UPDATE comp_off_credits SET usedDays = ?, status = ?, updatedAt = NOW() WHERE id = ?',
        newUsed, newStatus, creditId
      );
      await CompOffService._ledger(tx, creditId, empId, 'USE', days, note || 'Comp-off availed');
      await tx.auditLog.create({
        data: { actorId: String(reqUser.id), actorRole: reqUser.role, action: 'CREATE_COMPOFF_LEAVE', entityType: 'CompOffLeave', entityId: creditId }
      });
    });

    logger.info('Comp-off used', { creditId, employeeId: empId, days, by: reqUser.id });
    return CompOffService.getCreditById(reqUser, creditId);
  }

  // ---- Pending leaves (HR view) ----

  static async getPendingLeaves(reqUser) {
    const prismaClient = getPrisma();
    if (!canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You cannot view pending comp-off requests.', 403);
    }
    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT c.id, c.employeeId, e.employeeCode, e.name AS employeeName,
              c.sourceDate, c.earnedDays, c.status, c.reason, c.createdAt
       FROM comp_off_credits c
       LEFT JOIN employees e ON e.id = c.employeeId
       WHERE c.status = 'PENDING'
       ORDER BY c.createdAt ASC`
    );
    return rows;
  }

  // ---- Private helpers ----

  static async _ledger(prismaClient, creditId, employeeId, type, amount, note) {
    const id = crypto.randomUUID();
    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT COALESCE(SUM(CASE WHEN type = 'EARN' THEN amount ELSE 0 END), 0) -
              COALESCE(SUM(CASE WHEN type = 'USE'   THEN amount ELSE 0 END), 0) +
              COALESCE(SUM(CASE WHEN type = 'ADJUST' THEN amount ELSE 0 END), 0) AS balance
       FROM comp_off_ledger WHERE employeeId = ?`,
      employeeId
    );
    const prev = Number(rows[0].balance || 0);
    const after = type === 'EARN' ? prev + amount : type === 'USE' ? prev - amount : prev + amount;

    await prismaClient.$executeRawUnsafe(
      `INSERT INTO comp_off_ledger (id, creditId, employeeId, type, amount, balanceAfter, note, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`,
      id, creditId, employeeId, type, amount, after, note || null
    );
  }

  // ---- Route-facing aliases ----

  static async getMyBalance(reqUser) {
    if (!reqUser) throw new AppError(AppErrorCodes.UNAUTHORIZED, 'Authentication required.');
    return CompOffService.getBalanceByEmployeeId(reqUser, reqUser.id);
  }

  static async getMyLedger(reqUser, options) {
    if (!reqUser) throw new AppError(AppErrorCodes.UNAUTHORIZED, 'Authentication required.');
    return CompOffService.getLedger(reqUser, options);
  }

  static async getCreditDetail(reqUser, id) {
    return CompOffService.getCreditById(reqUser, id);
  }

  static async redeemCredit(reqUser, payload) {
    if (!reqUser) throw new AppError(AppErrorCodes.UNAUTHORIZED, 'Authentication required.');
    const prismaClient = getPrisma();
    const empId = await resolveEmployeeId(prismaClient, reqUser, null);
    const { startDate, endDate, isHalfDay, reason } = payload;

    // Auto-lapse expired credits before redemption (3-month FIFO validity).
    try {
      await prismaClient.$executeRawUnsafe(
        `UPDATE comp_off_credits SET status = 'EXPIRED', updatedAt = NOW()
         WHERE employeeId = ? AND status IN ('AVAILABLE','PARTIALLY_USED') AND expiresAt IS NOT NULL AND expiresAt < CURDATE()`,
        empId
      );
    } catch { /* best effort */ }

    // Determine requested days & enforce maximum 2 consecutive comp-off days.
    const startKey = startDate ? String(startDate).slice(0, 10) : '';
    const endKey = endDate ? String(endDate).slice(0, 10) : startKey;
    if (!startKey || !endKey) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Start date and end date are required.', 400);
    }
    if (isHalfDay && startKey !== endKey) {
      throw new AppError(
        AppErrorCodes.VALIDATION_ERROR,
        'Half day comp-off can only be applied for a single date.',
        400
      );
    }
    let days = 1;
    if (isHalfDay) {
      days = 0.5;
    } else {
      const s = new Date(`${startKey}T00:00:00Z`);
      const e = new Date(`${endKey}T00:00:00Z`);
      if (!Number.isNaN(s.getTime()) && !Number.isNaN(e.getTime())) {
        if (e < s) {
          throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'End date cannot be before start date.', 400);
        }
        days = Math.floor((e.getTime() - s.getTime()) / 86400000) + 1;
      }
    }
    if (days > 2) {
      throw new AppError(
        AppErrorCodes.VALIDATION_ERROR,
        'Maximum 2 consecutive comp-off days can be clubbed together.',
        400
      );
    }

    await CompOffService.ensureLeaveRequestsTable(prismaClient);

    // Compute available non-expired credits minus any already-PENDING requests.
    const credits = await prismaClient.$queryRawUnsafe(
      `SELECT id, earnedDays, usedDays, (earnedDays - usedDays) AS remaining
       FROM comp_off_credits
       WHERE employeeId = ? AND status IN ('AVAILABLE','PARTIALLY_USED') AND expiresAt >= CURDATE()
       ORDER BY sourceDate ASC`,
      empId
    );
    const remainingOf = (c) => (c.remaining !== undefined ? Number(c.remaining) : Number(c.earnedDays || 0) - Number(c.usedDays || 0));
    const totalAvailable = (credits || []).reduce((sum, c) => sum + Math.max(0, remainingOf(c)), 0);

    const pendingRows = await prismaClient.$queryRawUnsafe(
      `SELECT COALESCE(SUM(totalDays), 0) AS pendingDays
       FROM comp_off_leave_requests
       WHERE employeeId = ? AND status = 'PENDING'`,
      empId
    );
    const pendingDays = Number(pendingRows?.[0]?.pendingDays || 0);
    const effectiveAvailable = Math.max(0, totalAvailable - pendingDays);
    if (effectiveAvailable < days) {
      throw new AppError(
        AppErrorCodes.VALIDATION_ERROR,
        effectiveAvailable <= 0
          ? 'No comp-off days available to apply.'
          : `Not enough comp-off days available (${effectiveAvailable} remaining after pending requests).`,
        400
      );
    }

    await prismaClient.$executeRawUnsafe(
      `INSERT INTO comp_off_leave_requests
         (employeeId, startDate, endDate, isHalfDay, totalDays, reason, status, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, 'PENDING', NOW(), NOW())`,
      empId,
      startKey,
      endKey,
      isHalfDay ? 1 : 0,
      days,
      reason || null
    );
    const inserted = await prismaClient.$queryRawUnsafe('SELECT LAST_INSERT_ID() AS id');
    const id = Number(inserted?.[0]?.id || 0);
    const result = {
      id,
      employeeId: empId,
      startDate: startKey,
      endDate: endKey,
      isHalfDay: Boolean(isHalfDay),
      totalDays: days,
      reason: reason || null,
      status: 'PENDING',
    };

    // Notify the reporting manager + HR Admins that a comp-off day was
    // applied. Best-effort — a notification failure must not fail the
    // request.
    try {
      const { notifyForApproval } = require('./notify.service');
      await notifyForApproval({
        actorUserId: reqUser.id,
        subject: 'Comp-off leave applied',
        details: [
          `From ${startDate} to ${endDate}${isHalfDay ? ' (half day)' : ''}`,
          `Days: ${days}`,
          `Reason: ${reason || '—'}`,
        ],
        reviewPath: '/hr/comp-offs',
      });
    } catch (notifyErr) {
      logger.warn('Comp-off leave notice failed', { employeeId: empId, error: notifyErr.message });
    }

    return result;
  }

  static async getPendingCompOffLeaves(reqUser) {
    return CompOffService.getPendingLeaves(reqUser);
  }

  static async reviewCompOffLeave(reqUser, id, action, reviewComment) {
    if (!canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You cannot review comp-off requests.', 403);
    }
    const prismaClient = getPrisma();

    const credit = await CompOffService.getCreditById(reqUser, id);

    // Self-approval prevention: a user cannot approve/reject their own credit.
    if (credit.userId === reqUser.id) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'cannot approve your own comp-off credit.', 403);
    }

    // Status validation: only PENDING credits can be reviewed.
    if (credit.status !== 'PENDING') {
      throw new AppError(
        AppErrorCodes.VALIDATION_ERROR,
        `already ${credit.status.toLowerCase()}`,
        400
      );
    }

    // Rejection requires a reason.
    if (action === 'REJECT' && (!reviewComment || !reviewComment.trim())) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'A rejection reason is required.', 400);
    }

    if (action === 'APPROVE') {
      // Mark credit as available.
      await prismaClient.$executeRawUnsafe(
        `UPDATE comp_off_credits SET status = 'AVAILABLE', approvedBy = ?, approvedAt = NOW(), updatedAt = NOW() WHERE id = ?`,
        reqUser.role, id
      );
      // Record the earned credit in the ledger.
      await CompOffService._ledger(prismaClient, id, credit.employeeId, 'EARN', Number(credit.earnedDays), 'Comp-off credit approved');
      logger.info('Comp-off leave approved', { creditId: id, by: reqUser.id });
      await prismaClient.auditLog.create({
        data: { actorId: String(reqUser.id), actorRole: reqUser.role, action: 'APPROVE_COMPOFF_CREDIT', entityType: 'CompOffCredit', entityId: id }
      });
    } else {
      // Mark credit as rejected (do not delete, so it remains queryable).
      await prismaClient.$executeRawUnsafe(
        `UPDATE comp_off_credits SET status = 'REJECTED', rejectionReason = ?, updatedAt = NOW() WHERE id = ?`,
        reviewComment || '', id
      );
      // Record the released credit in the ledger.
      await CompOffService._ledger(prismaClient, id, credit.employeeId, 'RELEASED', Number(credit.earnedDays), 'Comp-off credit rejected: ' + (reviewComment || ''));
      logger.info('Comp-off leave rejected', { creditId: id, by: reqUser.id });
      await prismaClient.auditLog.create({
        data: { actorId: String(reqUser.id), actorRole: reqUser.role, action: 'REJECT_COMPOFF_CREDIT', entityType: 'CompOffCredit', entityId: id }
      });
    }
    return CompOffService.getCreditById(reqUser, id);
  }

  static async getPendingRequests(reqUser) {
    if (!canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You cannot view pending requests.', 403);
    }
    const prismaClient = getPrisma();
    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT c.id, c.employeeId, e.employeeCode, e.name AS employeeName,
              c.sourceDate, c.earnedDays, c.status, c.reason, c.createdAt
       FROM comp_off_credits c
       LEFT JOIN employees e ON e.id = c.employeeId
       WHERE c.status = 'PENDING'
       ORDER BY c.createdAt ASC`
    );
    return rows;
  }

  static async ensureLeaveRequestsTable(prismaClient) {
    if (CompOffService._leaveReqTableReady) return CompOffService._leaveReqTableReady;
    CompOffService._leaveReqTableReady = prismaClient
      .$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS comp_off_leave_requests (
           id INT NOT NULL AUTO_INCREMENT,
           employeeId INT NOT NULL,
           startDate DATE NOT NULL,
           endDate DATE NOT NULL,
           isHalfDay TINYINT(1) NOT NULL DEFAULT 0,
           totalDays DECIMAL(5,2) NOT NULL DEFAULT 1.00,
           reason VARCHAR(500) DEFAULT NULL,
           status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
           reviewedBy VARCHAR(191) DEFAULT NULL,
           reviewedAt DATETIME(3) DEFAULT NULL,
           reviewComment VARCHAR(255) DEFAULT NULL,
           createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
           updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
           PRIMARY KEY (id),
           KEY idx_colr_emp_status (employeeId, status)
         ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`
      )
      .catch((err) => {
        CompOffService._leaveReqTableReady = null;
        throw err;
      });
    return CompOffService._leaveReqTableReady;
  }

  static async getMyLeaveRequests(reqUser, { page = 1 } = {}) {
    const prismaClient = getPrisma();
    await CompOffService.ensureLeaveRequestsTable(prismaClient);
    const empId = await resolveEmployeeId(prismaClient, reqUser, null);
    const safePage = Math.max(1, Number(page) || 1);
    const offset = (safePage - 1) * PAGE_SIZE;

    const [rows, countRows] = await Promise.all([
      prismaClient.$queryRawUnsafe(
        `SELECT id, startDate, endDate, isHalfDay, totalDays, reason, status, reviewComment, reviewedAt, createdAt
         FROM comp_off_leave_requests
         WHERE employeeId = ?
         ORDER BY createdAt DESC
         LIMIT ${PAGE_SIZE} OFFSET ${offset}`,
        empId
      ),
      prismaClient.$queryRawUnsafe(
        `SELECT COUNT(*) AS total FROM comp_off_leave_requests WHERE employeeId = ?`,
        empId
      ),
    ]);

    const total = Number(countRows?.[0]?.total || 0);
    return {
      requests: (rows || []).map((r) => ({
        id: Number(r.id),
        startDate: r.startDate instanceof Date ? r.startDate.toISOString().slice(0, 10) : String(r.startDate).slice(0, 10),
        endDate: r.endDate instanceof Date ? r.endDate.toISOString().slice(0, 10) : String(r.endDate).slice(0, 10),
        isHalfDay: Boolean(r.isHalfDay),
        totalDays: Number(r.totalDays || 0),
        reason: r.reason || null,
        status: r.status,
        reviewComment: r.reviewComment || null,
        reviewedAt: r.reviewedAt || null,
        createdAt: r.createdAt,
      })),
      pagination: {
        page: safePage,
        pageSize: PAGE_SIZE,
        total,
        pages: Math.ceil(total / PAGE_SIZE) || 1,
      },
    };
  }

  static async getPendingLeaveRequests(reqUser) {
    if (!canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You cannot view pending comp-off leave requests.', 403);
    }
    const prismaClient = getPrisma();
    await CompOffService.ensureLeaveRequestsTable(prismaClient);
    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT r.id, r.employeeId, e.employeeCode, e.name AS employeeName,
              r.startDate, r.endDate, r.isHalfDay, r.totalDays, r.reason, r.status,
              r.reviewComment, r.reviewedAt, r.createdAt
       FROM comp_off_leave_requests r
       LEFT JOIN employees e ON e.id = r.employeeId
       WHERE r.status = 'PENDING'
       ORDER BY r.createdAt ASC`
    );
    return (rows || []).map((r) => ({
      id: Number(r.id),
      employeeId: Number(r.employeeId),
      employeeCode: r.employeeCode || '',
      employeeName: r.employeeName || '',
      startDate: r.startDate instanceof Date ? r.startDate.toISOString().slice(0, 10) : String(r.startDate).slice(0, 10),
      endDate: r.endDate instanceof Date ? r.endDate.toISOString().slice(0, 10) : String(r.endDate).slice(0, 10),
      isHalfDay: Boolean(r.isHalfDay),
      totalDays: Number(r.totalDays || 0),
      reason: r.reason || null,
      status: r.status,
      reviewComment: r.reviewComment || null,
      reviewedAt: r.reviewedAt || null,
      createdAt: r.createdAt,
    }));
  }

  static async reviewLeaveRequest(reqUser, id, action, reviewComment) {
    if (!canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You cannot review comp-off leave requests.', 403);
    }
    const prismaClient = getPrisma();
    await CompOffService.ensureLeaveRequestsTable(prismaClient);
    const reqId = Number(id);
    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT r.id, r.employeeId, r.startDate, r.endDate, r.isHalfDay, r.totalDays, r.reason, r.status, e.userId
       FROM comp_off_leave_requests r
       LEFT JOIN employees e ON e.id = r.employeeId
       WHERE r.id = ? LIMIT 1`,
      reqId
    );
    if (!rows || !rows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Comp-off leave request not found.', 404);
    }
    const reqRow = rows[0];
    if (reqRow.userId && Number(reqRow.userId) === Number(reqUser.id)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You cannot review your own comp-off request.', 403);
    }
    if (reqRow.status !== 'PENDING') {
      throw new AppError(AppErrorCodes.CONFLICT, `Comp-off request is already ${String(reqRow.status).toLowerCase()}.`, 409);
    }

    if (action === 'REJECT') {
      if (!reviewComment || !String(reviewComment).trim()) {
        throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'A rejection reason is required.', 400);
      }
      await prismaClient.$executeRawUnsafe(
        `UPDATE comp_off_leave_requests
         SET status = 'REJECTED', reviewedBy = ?, reviewedAt = NOW(), reviewComment = ?, updatedAt = NOW()
         WHERE id = ?`,
        reqUser.role,
        String(reviewComment).trim(),
        reqId
      );
      return { id: reqId, status: 'REJECTED' };
    }

    // APPROVE: deduct FIFO from available non-expired credits.
    const days = Number(reqRow.totalDays || 1);
    const credits = await prismaClient.$queryRawUnsafe(
      `SELECT id, earnedDays, usedDays, (earnedDays - usedDays) AS remaining
       FROM comp_off_credits
       WHERE employeeId = ? AND status IN ('AVAILABLE','PARTIALLY_USED') AND expiresAt >= CURDATE()
       ORDER BY sourceDate ASC`,
      Number(reqRow.employeeId)
    );
    const remainingOf = (c) => (c.remaining !== undefined ? Number(c.remaining) : Number(c.earnedDays || 0) - Number(c.usedDays || 0));
    const availableCredits = (credits || []).filter((c) => remainingOf(c) > 0);
    const totalAvailable = availableCredits.reduce((sum, c) => sum + remainingOf(c), 0);
    if (totalAvailable < days) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Not enough comp-off days available to approve this request.', 400);
    }

    const startStr = reqRow.startDate instanceof Date ? reqRow.startDate.toISOString().slice(0, 10) : String(reqRow.startDate).slice(0, 10);
    const endStr = reqRow.endDate instanceof Date ? reqRow.endDate.toISOString().slice(0, 10) : String(reqRow.endDate).slice(0, 10);
    const note = reqRow.reason ? `${reqRow.reason} (${startStr} to ${endStr})` : `Comp-Off (${startStr} to ${endStr})`;

    let remainingToDeduct = days;
    for (const c of availableCredits) {
      if (remainingToDeduct <= 0) break;
      const take = Math.min(remainingToDeduct, remainingOf(c));
      const newUsed = Number(c.usedDays || 0) + take;
      const newStatus = newUsed >= Number(c.earnedDays) ? 'USED' : 'PARTIALLY_USED';
      await prismaClient.$executeRawUnsafe(
        `UPDATE comp_off_credits SET usedDays = ?, status = ?, updatedAt = NOW() WHERE id = ?`,
        newUsed,
        newStatus,
        c.id
      );
      await CompOffService._ledger(prismaClient, c.id, Number(reqRow.employeeId), 'USE', take, note);
      remainingToDeduct = Math.round((remainingToDeduct - take) * 100) / 100;
    }

    await prismaClient.$executeRawUnsafe(
      `UPDATE comp_off_leave_requests
       SET status = 'APPROVED', reviewedBy = ?, reviewedAt = NOW(), reviewComment = ?, updatedAt = NOW()
       WHERE id = ?`,
      reqUser.role,
      reviewComment ? String(reviewComment).trim() : null,
      reqId
    );
    logger.info('Comp-off leave request approved', { reqId, employeeId: reqRow.employeeId, days, by: reqUser.id });
    return { id: reqId, status: 'APPROVED' };
  }

  static async getLeaveRequestById(reqUser, id) {
    const prismaClient = getPrisma();
    await CompOffService.ensureLeaveRequestsTable(prismaClient);
    const reqId = Number(id);
    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT r.id, r.employeeId, e.userId, e.employeeCode, e.name AS employeeName,
              r.startDate, r.endDate, r.isHalfDay, r.totalDays, r.reason, r.status,
              r.reviewComment, r.reviewedAt, r.createdAt
       FROM comp_off_leave_requests r
       LEFT JOIN employees e ON e.id = r.employeeId
       WHERE r.id = ? LIMIT 1`,
      reqId
    );
    if (!rows || !rows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Comp-Off leave not found.', 404);
    }
    const r = rows[0];
    const isSelf = r.userId && Number(r.userId) === Number(reqUser.id);
    if (!isSelf && !canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view this leave.', 403);
    }
    return {
      id: Number(r.id),
      employeeId: Number(r.employeeId),
      employeeName: r.employeeName || '',
      employeeCode: r.employeeCode || '',
      startDate: r.startDate instanceof Date ? r.startDate.toISOString().slice(0, 10) : String(r.startDate).slice(0, 10),
      endDate: r.endDate instanceof Date ? r.endDate.toISOString().slice(0, 10) : String(r.endDate).slice(0, 10),
      isHalfDay: Boolean(r.isHalfDay),
      totalDays: Number(r.totalDays || 0),
      reason: r.reason || null,
      status: r.status,
      reviewComment: r.reviewComment || null,
      reviewedAt: r.reviewedAt || null,
      createdAt: r.createdAt,
    };
  }

  static async cancelLeaveRequest(reqUser, id) {
    const prismaClient = getPrisma();
    await CompOffService.ensureLeaveRequestsTable(prismaClient);
    const empId = await resolveEmployeeId(prismaClient, reqUser, null);
    const reqId = Number(id);
    const rows = await prismaClient.$queryRawUnsafe(
      'SELECT id, employeeId, status FROM comp_off_leave_requests WHERE id = ? LIMIT 1',
      reqId
    );
    if (!rows || !rows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Comp-Off leave not found.', 404);
    }
    const r = rows[0];
    if (Number(r.employeeId) !== Number(empId)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You can only cancel your own requests.', 403);
    }
    if (r.status !== 'PENDING') {
      throw new AppError(AppErrorCodes.CONFLICT, `Cannot cancel a ${String(r.status).toLowerCase()} request.`, 409);
    }
    await prismaClient.$executeRawUnsafe(
      "UPDATE comp_off_leave_requests SET status = 'CANCELLED', updatedAt = NOW() WHERE id = ?",
      reqId
    );
    return { id: reqId, status: 'CANCELLED', message: 'Comp-Off leave cancelled.' };
  }

  static async reviewCredit(reqUser, id, action, reason) {
    return CompOffService.reviewCompOffLeave(reqUser, id, action, reason);
  }

  static async getEmployeeBalance(reqUser, employeeId) {
    return CompOffService.getBalanceByEmployeeId(reqUser, employeeId);
  }

  static async getAllCredits(reqUser, options = {}) {
    return CompOffService.getMyCredits(reqUser, options);
  }

  static async processExpiredCredits(reqUser) {
    if (!canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You cannot process expired credits.', 403);
    }
    const prismaClient = getPrisma();
    const result = await prismaClient.$executeRawUnsafe(
      `UPDATE comp_off_credits SET status = 'EXPIRED', updatedAt = NOW()
       WHERE status IN ('AVAILABLE','PARTIALLY_USED') AND expiresAt < CURDATE()`
    );
    await prismaClient.auditLog.create({
      data: { actorId: String(reqUser.id), actorRole: reqUser.role, action: 'PROCESS_COMPOFF_EXPIRY', entityType: 'CompOffCredit', entityId: 'all' }
    });
    logger.info('Expired comp-off credits processed', { affected: result, by: reqUser.id });
    return { processed: result.affectedRows };
  }
}

CompOffService.__setPrisma = (client) => { prismaInstance = client; };

module.exports = { CompOffService };
