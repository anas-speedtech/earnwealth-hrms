const crypto = require('crypto');
const { PrismaClient } = require('@prisma/client');
const { AppError, AppErrorCodes } = require('../errors/AppError');
const { Role } = require('../types/index');
const { moduleLogger } = require('../utils/logger');
const { NotificationService } = require('./notification.service');
const logger = moduleLogger('services.leave.service');
const {
  getTodayIST,
  countWorkingDays,
  formatDateKey,
  canAccessAll,
} = require('../utils/date-utils');

let prismaInstance;
function getPrisma() {
  if (!prismaInstance) {
    prismaInstance = new PrismaClient();
  }
  return prismaInstance;
}

const PAGE_SIZE = 20;

// Every new joiner serves a 6-month probation period from the date of
// joining. During probation the employee may apply for NO leave type other
// than PROBATION (Probation Leave) — enforced below in applyLeave.
const PROBATION_MONTHS = 6;

/**
 * An employee is in probation when now < joiningDate + PROBATION_MONTHS.
 * Returns { inProbation, probationEnds } so callers can message the exact
 * date to the employee. A missing/invalid joining date is treated as NOT in
 * probation (existing staff whose date was never recorded keep full access).
 */
function probationStatus(joiningDate) {
  const joined = joiningDate ? new Date(joiningDate) : null;
  if (!joined || Number.isNaN(joined.getTime())) {
    return { inProbation: false, probationEnds: null };
  }
  const ends = new Date(joined);
  ends.setMonth(ends.getMonth() + PROBATION_MONTHS);
  return {
    inProbation: new Date() < ends,
    probationEnds: ends.toISOString().slice(0, 10),
  };
}

/**
 * Leave module.
 *
 * Written against the live MySQL tables with raw SQL rather than Prisma models:
 * the deployed `leaves` table is narrower than the original design (one `type`
 * string column, no leaveTypeId), and `leave_balances` is a plain per-year
 * ledger. Raw SQL keeps the queries honest about what is actually stored.
 */

// Loads the holiday set used for working-day counting. Currently empty because
// no holiday calendar table is wired up yet; the hook is here so counts stay
// correct once one exists.
async function loadHolidaySet(prismaClient) {
  try {
    const { HolidayService } = require('./holiday.service');
    const istYear = new Date(Date.now() + 5.5 * 3600 * 1000).getUTCFullYear();
    await HolidayService.ensureRecurringForYear(prismaClient, istYear);
  } catch { /* non-fatal on mock prisma */ }
  const rows = await prismaClient.$queryRawUnsafe(
    'SELECT date FROM holidays'
  ).catch(() => []);
  return new Set(rows.map((r) => formatDateKey(new Date(r.date))));
}

function computeLeaveDays(row, holidaySet) {
  const stored = row?.totalDays;
  if (stored != null && stored !== '' && Number.isFinite(Number(stored)) && Number(stored) > 0) {
    return Math.round(Number(stored) * 100) / 100;
  }
  const isHalfDay = Boolean(Number(row?.isHalfDay));
  if (row?.startDate && row?.endDate) {
    const start = new Date(row.startDate);
    const end = new Date(row.endDate);
    const working = countWorkingDays(start, end, holidaySet || new Set(), isHalfDay);
    if (working > 0) return Math.round(working * 100) / 100;
    if (isHalfDay) return 0.5;
    const diff = Math.round((end.getTime() - start.getTime()) / 86400000) + 1;
    if (Number.isFinite(diff) && diff > 0) return diff;
  }
  return isHalfDay ? 0.5 : 1;
}

async function resolveEmployeeId(prismaClient, reqUser, targetEmployeeId) {
  if (!targetEmployeeId || targetEmployeeId === reqUser.id) {
    const rows = await prismaClient.$queryRawUnsafe(
      'SELECT id FROM employees WHERE userId = ? LIMIT 1',
      reqUser.id
    );
    if (!rows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee profile not found.', 404);
    }
    return rows[0].id;
  }

  if (!canAccessAll(reqUser)) {
    throw new AppError(AppErrorCodes.FORBIDDEN, 'You can only access your own leave records.', 403);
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

class LeaveService {
  // ---- Leave Types ----

  /**
   * Lists active leave types. For an employee caller (reqUser with a linked
   * employee record) still in their 6-month probation period, the list is
   * restricted to Probation Leave — the Apply Leave screen shows exactly what
   * they are allowed to apply for. The backend gate in applyLeave is the
   * authority; this only keeps the picker honest.
   */
  static async listLeaveTypes(reqUser) {
    const prismaClient = getPrisma();
    let types = await prismaClient.$queryRawUnsafe(
      `SELECT id, name, displayName, description, code, classification,
              isHalfDayAllowed, isActive,
              annualEntitlementDays, isUnlimited, appliesToBoardLevel
       FROM leave_types
       WHERE isActive = 1
       ORDER BY displayName ASC`
    );

    // Probation restriction on the picker (the applyLeave gate is the
    // authority; this just shows probationers only what they may apply).
    if (reqUser && reqUser.role === Role.EMPLOYEE) {
      const rows = await prismaClient.$queryRawUnsafe(
        'SELECT joiningDate FROM employees WHERE userId = ? LIMIT 1',
        reqUser.id
      );
      if (rows.length && probationStatus(rows[0].joiningDate).inProbation) {
        types = types.filter((t) => t.name === 'PROBATION');
      }
    }
    return types;
  }

  // ---- Balances ----

  /**
   * Available balance per leave type for one employee in a given year.
   * Balances come from leave_balances; any type with no row shows as zero
   * rather than being omitted, so the UI can render every type.
   */
  static async getBalances(prismaClient, employeeId, year) {
    const empId = Number(employeeId);
    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT lt.id AS leaveTypeId, lt.name, lt.displayName, lt.code,
              lt.classification, lt.isHalfDayAllowed, lt.isUnlimited, lt.appliesToBoardLevel,
              COALESCE(lb.openingBalance, 0)   AS openingBalance,
              COALESCE(lb.accruedBalance, 0)  AS accruedBalance,
              COALESCE(lb.usedBalance, 0)     AS usedBalance,
              COALESCE(lb.reservedBalance, 0) AS reservedBalance,
              COALESCE(lb.availableBalance, 0) AS availableBalance,
              CASE WHEN lb.id IS NOT NULL THEN 1 ELSE 0 END AS hasBalance,
              EXISTS(
                SELECT 1 FROM leave_balances lb_any
                WHERE lb_any.employeeId = ? AND BINARY lb_any.leaveTypeId = BINARY lt.id
              ) AS configured
       FROM leave_types lt
       LEFT JOIN leave_balances lb
         ON BINARY lb.leaveTypeId = BINARY lt.id AND lb.employeeId = ? AND lb.year = ?
       WHERE lt.isActive = 1
       ORDER BY lt.displayName ASC`,
      empId,
      empId,
      year
    );
    return (rows || []).map((r) => ({
      ...r,
      isHalfDayAllowed: Boolean(Number(r.isHalfDayAllowed)),
      isUnlimited: Boolean(Number(r.isUnlimited)),
      appliesToBoardLevel: Boolean(Number(r.appliesToBoardLevel)),
      openingBalance: Number(r.openingBalance ?? 0),
      accruedBalance: Number(r.accruedBalance ?? 0),
      usedBalance: Number(r.usedBalance ?? 0),
      reservedBalance: Number(r.reservedBalance ?? 0),
      availableBalance: Number(r.availableBalance ?? 0),
      hasBalance: Boolean(Number(r.hasBalance)),
      configured: Boolean(Number(r.configured)),
    }));
  }

  static async getMyBalances(reqUser, targetEmployeeId) {
    const prismaClient = getPrisma();
    const employeeId = await resolveEmployeeId(prismaClient, reqUser, targetEmployeeId);
    const year = new Date().getFullYear();
    return LeaveService.getBalances(prismaClient, employeeId, year);
  }

  // ---- Requests ----

  /**
   * Leave applications. Employees see their own; HR and above see everyone
   * within their scope, with optional status filtering and pagination.
   */
  static async getRequests(prismaClient, reqUser, { page = 1, status, employeeId, selfOnly = false } = {}) {
    await LeaveService.ensureLeavesTypeColumn(prismaClient);
    const offset = (page - 1) * PAGE_SIZE;
    const scopeAll = !selfOnly && canAccessAll(reqUser);

    const conditions = [];
    const params = [];

    if (scopeAll) {
      if (employeeId) {
        conditions.push('l.employeeId = ?');
        params.push(employeeId);
      }
    } else {
      const own = await prismaClient.$queryRawUnsafe(
        'SELECT id FROM employees WHERE userId = ? LIMIT 1',
        reqUser.id
      );
      if (!own.length) {
        return { requests: [], pagination: { page, pageSize: PAGE_SIZE, total: 0, pages: 0 } };
      }
      conditions.push('l.employeeId = ?');
      params.push(own[0].id);
    }

    if (status) {
      conditions.push('l.status = ?');
      params.push(status);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const [rows, countRows, holidaySet] = await Promise.all([
      prismaClient.$queryRawUnsafe(
        `SELECT l.id, l.employeeId, e.employeeCode, e.name AS employeeName,
                l.type, lt.displayName AS leaveTypeName, lt.code AS leaveTypeCode,
                l.status, l.startDate, l.endDate, l.isHalfDay, l.totalDays, l.reason,
                l.approverId, l.approverNote, l.createdAt, l.updatedAt
         FROM leaves l
         LEFT JOIN employees e ON e.id = l.employeeId
         LEFT JOIN leave_types lt ON BINARY lt.name = BINARY l.type
         ${where}
         ORDER BY l.createdAt DESC
         LIMIT ${PAGE_SIZE} OFFSET ${offset}`,
        ...params
      ),
      prismaClient.$queryRawUnsafe(
        `SELECT COUNT(*) AS total FROM leaves l ${where}`,
        ...params
      ),
      loadHolidaySet(prismaClient),
    ]);

    const total = Number(countRows[0].total);
    return {
      requests: rows.map((r) => ({
        ...r,
        isHalfDay: Boolean(Number(r.isHalfDay)),
        totalDays: computeLeaveDays(r, holidaySet),
      })),
      pagination: { page, pageSize: PAGE_SIZE, total, pages: Math.ceil(total / PAGE_SIZE) },
    };
  }

  static async getMyRequests(reqUser, options) {
    const prismaClient = getPrisma();
    return LeaveService.getRequests(prismaClient, reqUser, { ...options, selfOnly: true });
  }

  static async getAllRequests(reqUser, options) {
    const prismaClient = getPrisma();
    return LeaveService.getRequests(prismaClient, reqUser, options);
  }

  /**
   * Leave-type tiles for the HR broad view. For the selected month (and, if a
   * specific day is chosen, that day) it returns per-type counts plus the
   * requests that back each tile so the UI can drill in. Counts are based on
   * requests that overlap the period, which is what matters for planning.
   */
  static async getTiles(reqUser, { year, month, day }) {
    if (!canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view leave tiles.', 403);
    }
    const prismaClient = getPrisma();
    await LeaveService.ensureLeavesTypeColumn(prismaClient);

    const yearNum = Number(year) || new Date().getFullYear();
    const monthNum = Number(month) || new Date().getMonth() + 1;
    const dayNum = Number(day) || 0;

    // Build YYYY-MM-DD period bounds so MySQL DATE comparison has zero TZ drift.
    const pad2 = (n) => String(n).padStart(2, '0');
    let periodStart, periodEnd;
    if (dayNum > 0) {
      periodStart = `${yearNum}-${pad2(monthNum)}-${pad2(dayNum)}`;
      const nextDay = new Date(Date.UTC(yearNum, monthNum - 1, dayNum + 1));
      periodEnd = `${nextDay.getUTCFullYear()}-${pad2(nextDay.getUTCMonth() + 1)}-${pad2(nextDay.getUTCDate())}`;
    } else {
      periodStart = `${yearNum}-${pad2(monthNum)}-01`;
      const nextMonth = new Date(Date.UTC(yearNum, monthNum, 1));
      periodEnd = `${nextMonth.getUTCFullYear()}-${pad2(nextMonth.getUTCMonth() + 1)}-01`;
    }

    const [rows, holidaySet] = await Promise.all([
      prismaClient.$queryRawUnsafe(
        `SELECT l.id, l.employeeId, e.employeeCode, e.name AS employeeName,
                l.type, COALESCE(lt.displayName, l.type) AS leaveTypeName, lt.code AS leaveTypeCode,
                l.status, l.startDate, l.endDate, l.isHalfDay, l.totalDays, l.reason
         FROM leaves l
         LEFT JOIN employees e ON e.id = l.employeeId
         LEFT JOIN leave_types lt ON BINARY lt.name = BINARY l.type
         WHERE l.endDate >= ? AND l.startDate < ?
         ORDER BY l.startDate ASC`,
        periodStart,
        periodEnd
      ),
      loadHolidaySet(prismaClient),
    ]);

    const byType = new Map();
    for (const rawRow of rows) {
      const row = {
        ...rawRow,
        isHalfDay: Boolean(Number(rawRow.isHalfDay)),
        totalDays: computeLeaveDays(rawRow, holidaySet),
      };
      const key = row.leaveTypeCode || row.type || 'OTHER';
      if (!byType.has(key)) {
        byType.set(key, {
          key,
          code: key,
          name: row.leaveTypeName || row.type || 'Other',
          total: 0,
          pending: 0,
          approved: 0,
          rejected: 0,
          requests: [],
        });
      }
      const tile = byType.get(key);
      tile.total++;
      if (row.status === 'PENDING') tile.pending++;
      else if (row.status === 'APPROVED') tile.approved++;
      else if (row.status === 'REJECTED') tile.rejected++;
      tile.requests.push(row);
    }

    return {
      year: yearNum,
      month: monthNum,
      day: dayNum || null,
      tiles: Array.from(byType.values()),
    };
  }

  static async getPendingRequests(reqUser) {
    const prismaClient = getPrisma();
    await LeaveService.ensureLeavesTypeColumn(prismaClient);
    const [rows, holidaySet] = await Promise.all([
      prismaClient.$queryRawUnsafe(
        `SELECT l.id, l.employeeId, e.employeeCode, e.name AS employeeName,
                l.type, lt.displayName AS leaveTypeName, lt.code AS leaveTypeCode,
                l.startDate, l.endDate, l.isHalfDay, l.totalDays, l.reason, l.createdAt
         FROM leaves l
         LEFT JOIN employees e ON e.id = l.employeeId
         LEFT JOIN leave_types lt ON BINARY lt.name = BINARY l.type
          WHERE l.status = 'PENDING'
         ORDER BY l.createdAt ASC`
      ),
      loadHolidaySet(prismaClient),
    ]);
    return rows.map((r) => ({
      ...r,
      isHalfDay: Boolean(Number(r.isHalfDay)),
      totalDays: computeLeaveDays(r, holidaySet),
    }));
  }

  static async getRequestById(reqUser, id) {
    const prismaClient = getPrisma();
    await LeaveService.ensureLeavesTypeColumn(prismaClient);
    const [rows, holidaySet] = await Promise.all([
      prismaClient.$queryRawUnsafe(
        `SELECT l.id, l.employeeId, e.userId, e.employeeCode, e.name AS employeeName,
                l.type, lt.displayName AS leaveTypeName, lt.code AS leaveTypeCode, l.status,
                l.startDate, l.endDate, l.isHalfDay, l.totalDays, l.reason,
                l.approverId, l.approverNote, l.createdAt, l.updatedAt
         FROM leaves l
         LEFT JOIN employees e ON e.id = l.employeeId
         LEFT JOIN leave_types lt ON BINARY lt.name = BINARY l.type
          WHERE l.id = ?
         LIMIT 1`,
        id
      ),
      loadHolidaySet(prismaClient),
    ]);
    if (!rows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Leave request not found.', 404);
    }
    const record = {
      ...rows[0],
      isHalfDay: Boolean(Number(rows[0].isHalfDay)),
      totalDays: computeLeaveDays(rows[0], holidaySet),
    };
    if (!canAccessAll(reqUser) && record.userId !== reqUser.id) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You can only access your own leave records.', 403);
    }
    return record;
  }

  // ---- Apply ----

  /**
   * Creates a leave application and reserves the days against the balance so
   * two pending applications cannot consume the same quota.
   */
  static async ensureLeavesTypeColumn(prismaClient) {
    if (LeaveService._leavesTypeReady) return LeaveService._leavesTypeReady;
    LeaveService._leavesTypeReady = (async () => {
      const cols = await prismaClient.$queryRawUnsafe(
        `SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = 'leaves'`
      );
      const colMap = new Map(
        (cols || []).map((c) => [
          String(c.COLUMN_NAME ?? c.column_name ?? '').toLowerCase(),
          String(c.DATA_TYPE ?? c.data_type ?? '').toLowerCase(),
        ])
      );
      const addColumnSafe = async (sql, colLabel) => {
        try {
          await prismaClient.$executeRawUnsafe(sql);
          logger.warn(`Added missing leaves.${colLabel} column`);
        } catch (err) {
          if (!/Duplicate column/i.test(String(err?.message || ''))) throw err;
        }
      };
      if (colMap.get('type') === 'enum') {
        await prismaClient.$executeRawUnsafe(
          "ALTER TABLE leaves MODIFY COLUMN `type` VARCHAR(50) NOT NULL DEFAULT 'CASUAL'"
        );
        logger.warn('Converted leaves.type from ENUM to VARCHAR(50)');
      }
      if (!colMap.has('ishalfday')) {
        await addColumnSafe(
          'ALTER TABLE leaves ADD COLUMN `isHalfDay` TINYINT(1) NOT NULL DEFAULT 0',
          'isHalfDay'
        );
      }
      if (!colMap.has('totaldays')) {
        await addColumnSafe(
          'ALTER TABLE leaves ADD COLUMN `totalDays` DECIMAL(5,2) NULL DEFAULT NULL',
          'totalDays'
        );
      }
      await LeaveService.backfillLegacyLeaveDays(prismaClient);
    })().catch((err) => {
      LeaveService._leavesTypeReady = null;
      throw err;
    });
    return LeaveService._leavesTypeReady;
  }

  /**
   * One-time idempotent backfill for historical `leaves` rows created before
   * `isHalfDay` / `totalDays` existed (`totalDays IS NULL`). Derives half-day
   * (0.5) automatically from existing DB records (same-day half-day WFH,
   * same-day half-day Comp-Off, same-day >=3h attendance shift, or explicit
   * half-day wording on the leave record) and refunds the over-deducted 0.5
   * balance on already-approved rows. Runs once per NULL row.
   */
  static async backfillLegacyLeaveDays(prismaClient) {
    let legacyRows = [];
    try {
      legacyRows = await prismaClient.$queryRawUnsafe(
        `SELECT id, employeeId, type, status, startDate, endDate, isHalfDay, reason
         FROM leaves
         WHERE totalDays IS NULL`
      );
    } catch {
      return;
    }
    if (!legacyRows || !legacyRows.length) return;

    const holidaySet = await loadHolidaySet(prismaClient);
    const halfDayReasonRe = /\b(half[\s-]?day|first[\s-]?half|second[\s-]?half|1st[\s-]?half|2nd[\s-]?half|0\.5\s*day)\b/i;

    for (const row of legacyRows) {
      const start = new Date(row.startDate);
      const end = new Date(row.endDate);
      const startKey = start.toISOString().slice(0, 10);
      const endKey = end.toISOString().slice(0, 10);
      let isHalf = Boolean(Number(row.isHalfDay));

      if (!isHalf && startKey === endKey) {
        // 1. Same-day half-day WFH request
        if (!isHalf) {
          const wfh = await prismaClient.$queryRawUnsafe(
            `SELECT id FROM wfh_requests
             WHERE employeeId = ? AND isHalfDay = 1 AND status IN ('APPROVED', 'PENDING')
               AND DATE(DATE_ADD(requestDate, INTERVAL 330 MINUTE)) = ?
             LIMIT 1`,
            row.employeeId, startKey
          ).catch(() => []);
          if (wfh && wfh.length) isHalf = true;
        }
        // 2. Same-day half-day Comp-Off request
        if (!isHalf) {
          const co = await prismaClient.$queryRawUnsafe(
            `SELECT id FROM comp_off_leave_requests
             WHERE employeeId = ? AND isHalfDay = 1 AND status IN ('APPROVED', 'PENDING')
               AND startDate <= ? AND endDate >= ?
             LIMIT 1`,
            row.employeeId, startKey, startKey
          ).catch(() => []);
          if (co && co.length) isHalf = true;
        }
        // 3. Worked a half-shift (>= 3 hours between IN and OUT) on the same date
        if (!isHalf) {
          const dayStart = new Date(`${startKey}T00:00:00Z`);
          const dayEnd = new Date(`${startKey}T23:59:59.999Z`);
          const punchSpan = await prismaClient.$queryRawUnsafe(
            `SELECT TIMESTAMPDIFF(MINUTE, MIN(punchTime), MAX(punchTime)) AS mins
             FROM attendance_logs
             WHERE employeeId = ? AND punchTime >= ? AND punchTime <= ?`,
            row.employeeId, dayStart, dayEnd
          ).catch(() => []);
          if (Number(punchSpan?.[0]?.mins || 0) >= 180) isHalf = true;
        }
        // 4. Explicit half-day text on the legacy leave record itself
        if (!isHalf && halfDayReasonRe.test(String(row.reason || ''))) {
          isHalf = true;
        }
      }

      const working = countWorkingDays(start, end, holidaySet, isHalf);
      const resolvedDays = working > 0
        ? Math.round(working * 100) / 100
        : isHalf
          ? 0.5
          : Math.max(1, Math.round((end.getTime() - start.getTime()) / 86400000) + 1);

      const affected = await prismaClient.$executeRawUnsafe(
        'UPDATE leaves SET isHalfDay = ?, totalDays = ? WHERE id = ? AND totalDays IS NULL',
        isHalf ? 1 : 0,
        resolvedDays,
        row.id
      );

      // Reconcile balance once if an already-approved legacy half-day leave had
      // previously been deducted as 1.0 day.
      if (Number(affected) > 0 && isHalf && row.status === 'APPROVED') {
        const typeRow = await prismaClient.$queryRawUnsafe(
          'SELECT id FROM leave_types WHERE BINARY name = BINARY ? LIMIT 1',
          row.type
        ).catch(() => []);
        if (typeRow && typeRow.length) {
          const year = start.getUTCFullYear();
          const balRows = await prismaClient.$queryRawUnsafe(
            `SELECT id, openingBalance, accruedBalance, usedBalance, reservedBalance
             FROM leave_balances
             WHERE employeeId = ? AND leaveTypeId = ? AND year = ?
             LIMIT 1`,
            row.employeeId, typeRow[0].id, year
          ).catch(() => []);
          if (balRows && balRows.length) {
            const bal = balRows[0];
            const opening = Number(bal.openingBalance || 0);
            const accrued = Number(bal.accruedBalance || 0);
            const reserved = Number(bal.reservedBalance || 0);
            const nextUsed = Math.max(0, Math.round((Number(bal.usedBalance || 0) - 0.5) * 100) / 100);
            const nextAvail = Math.max(0, Math.round((opening + accrued - nextUsed - reserved) * 100) / 100);
            await prismaClient.$executeRawUnsafe(
              'UPDATE leave_balances SET usedBalance = ?, availableBalance = ?, updatedAt = NOW() WHERE id = ?',
              nextUsed, nextAvail, bal.id
            ).catch(() => {});
          }
        }
      }
    }
    logger.info('Backfilled legacy leave totalDays/isHalfDay', { count: legacyRows.length });
  }

  static async applyLeave(reqUser, payload) {
    const prismaClient = getPrisma();
    await LeaveService.ensureLeavesTypeColumn(prismaClient);
    // The client sends the leave type's uuid as `leaveTypeId`; the `leaves.type`
    // column stores the type's NAME, so resolve the type row first.
    const { startDate, endDate, leaveTypeId, reason, isHalfDay = false } = payload;

    const own = await prismaClient.$queryRawUnsafe(
      'SELECT id, userId, joiningDate FROM employees WHERE userId = ? LIMIT 1',
      reqUser.id
    );
    if (!own.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee profile not found.', 404);
    }
    const employeeId = own[0].id;

    const start = new Date(startDate);
    const end = new Date(endDate);
    if (start > end) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'End date must be on or after the start date.', 400);
    }
    if (isHalfDay && formatDateKey(start) !== formatDateKey(end)) {
      throw new AppError(
        AppErrorCodes.VALIDATION_ERROR,
        'Half-day leave can only be applied for a single date.',
        400
      );
    }

    const holidaySet = await loadHolidaySet(prismaClient);
    const days = countWorkingDays(start, end, holidaySet, isHalfDay);
    if (days <= 0) {
      throw new AppError(
        AppErrorCodes.VALIDATION_ERROR,
        'The selected dates contain no working days.',
        400
      );
    }

    const typeRow = await prismaClient.$queryRawUnsafe(
      'SELECT id, name, code FROM leave_types WHERE id = ? AND isActive = 1 LIMIT 1',
      leaveTypeId
    );
    if (!typeRow.length) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Unknown leave type.', 400);
    }
    const typeName = typeRow[0].name;
    const typeCode = String(typeRow[0].code || '').toUpperCase();

    const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
    const todayStart = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate()));
    const oneMonthAgo = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth() - 1, istNow.getUTCDate()));
    const minAllowedStart = ['PL', 'SL'].includes(typeCode) || ['PRIVILEGE', 'SICK'].includes(typeName)
      ? oneMonthAgo
      : todayStart;
    if (start < minAllowedStart) {
      throw new AppError(
        AppErrorCodes.VALIDATION_ERROR,
        ['PL', 'SL'].includes(typeCode)
          ? 'Privilege Leave and Sick Leave can only be applied up to 1 month in the past.'
          : 'Past dates are not allowed for this leave type.',
        400
      );
    }

    // Probation policy: within the first 6 months from joining, the employee
    // may apply for Probation Leave only. The gate runs after type
    // resolution so the message can name the attempted type.
    const { inProbation, probationEnds } = probationStatus(own[0].joiningDate);
    if (inProbation && typeName !== 'PROBATION') {
      throw new AppError(
        AppErrorCodes.VALIDATION_ERROR,
        `You are on probation (until ${probationEnds}). Only Probation Leave can be applied for during the probation period.`,
        403
      );
    }

    // Employees may only apply for leave types that are configured for them
    // (a leave_balances row exists for this employee + type, in any year).
    // The Apply Leave screen hides the rest, this closes the backend gap.
    const configuredRows = await prismaClient.$queryRawUnsafe(
      'SELECT 1 FROM leave_balances WHERE employeeId = ? AND leaveTypeId = ? LIMIT 1',
      employeeId, typeRow[0].id
    );
    if (!configuredRows.length) {
      throw new AppError(
        AppErrorCodes.VALIDATION_ERROR,
        'This leave type is not configured for your account.',
        400
      );
    }

    // Reject an exact duplicate: same employee, type and dates still open.
    const duplicate = await prismaClient.$queryRawUnsafe(
      `SELECT id FROM leaves
       WHERE employeeId = ? AND type = ? AND startDate = ? AND endDate = ?
         AND status IN ('PENDING', 'APPROVED')
       LIMIT 1`,
      employeeId, typeName, start, end
    );
    if (duplicate.length) {
      throw new AppError(
        AppErrorCodes.CONFLICT,
        'A leave request for these dates is already pending or approved.',
        409
      );
    }

    // leaves.id is INT AUTO_INCREMENT in this database - do not supply an id.
    const year = start.getFullYear();

    let newLeaveId = null;
    await prismaClient.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `INSERT INTO leaves (employeeId, type, status, startDate, endDate, isHalfDay, totalDays, reason, createdAt, updatedAt)
         VALUES (?, ?, 'PENDING', ?, ?, ?, ?, ?, NOW(), NOW())`,
        employeeId, typeName, start, end, isHalfDay ? 1 : 0, days, reason
      );
      const inserted = await tx.$queryRawUnsafe('SELECT LAST_INSERT_ID() AS id');
      newLeaveId = Number(inserted[0].id);

      const balanceRows = await tx.$queryRawUnsafe(
        'SELECT id, availableBalance, reservedBalance FROM leave_balances WHERE employeeId = ? AND leaveTypeId = ? AND year = ? LIMIT 1',
        employeeId, typeRow[0].id, year
      );

      if (balanceRows.length) {
        const bal = balanceRows[0];
        const reserved = Number(bal.reservedBalance) + days;
        if (reserved > Number(bal.availableBalance)) {
          throw new AppError(
            AppErrorCodes.VALIDATION_ERROR,
            'Not enough leave balance available.',
            400
          );
        }
        await tx.$executeRawUnsafe(
          'UPDATE leave_balances SET reservedBalance = ?, updatedAt = NOW() WHERE id = ?',
          reserved, bal.id
        );
      }
    });

    logger.info('Leave applied', { leaveId: newLeaveId, employeeId, type: typeName, days });

    // Notify the reporting manager + HR Admins that a review is needed.
    // Best-effort — a notification failure must not fail the request.
    try {
      const { notifyForApproval } = require('./notify.service');
      await notifyForApproval({
        actorUserId: reqUser.id,
        subject: 'New leave request',
        details: [
          `Type: ${typeName}`,
          `From ${formatDateKey(start)} to ${formatDateKey(end)}${isHalfDay ? ' (half day)' : ''}`,
          `Working days: ${days}`,
          `Reason: ${reason || '—'}`,
        ],
        reviewPath: '/hr/leaves?tab=requests',
      });
    } catch (notifyErr) {
      logger.warn('Leave approval notice failed', { leaveId: newLeaveId, error: notifyErr.message });
    }

    return LeaveService.getRequestById(reqUser, newLeaveId);
  }

  // ---- Cancel ----

  static async cancelLeave(reqUser, id) {
    const prismaClient = getPrisma();
    const record = await LeaveService.getRequestById(reqUser, id);

    if (record.status === 'CANCELLED') {
      throw new AppError(AppErrorCodes.CONFLICT, 'This request is already cancelled.', 409);
    }
    if (record.status === 'REJECTED') {
      throw new AppError(AppErrorCodes.CONFLICT, 'A rejected request cannot be cancelled.', 409);
    }

    await prismaClient.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        'UPDATE leaves SET status = ?, approverNote = ?, updatedAt = NOW() WHERE id = ?',
        'CANCELLED', 'Cancelled by employee', id
      );

      // Release any days this request had reserved.
      const typeRow = await tx.$queryRawUnsafe(
        'SELECT id FROM leave_types WHERE name = ? LIMIT 1',
        record.type
      );
      if (typeRow.length) {
        const year = new Date(record.startDate).getFullYear();
        const holidaySet = await loadHolidaySet(tx);
        const days = computeLeaveDays(record, holidaySet);
        await tx.$executeRawUnsafe(
          `UPDATE leave_balances
           SET reservedBalance = GREATEST(0, reservedBalance - ?), updatedAt = NOW()
           WHERE employeeId = ? AND leaveTypeId = ? AND year = ?`,
          days, record.employeeId, typeRow[0].id, year
        );
      }
    });

    logger.info('Leave cancelled', { leaveId: id, by: reqUser.id });
    return LeaveService.getRequestById(reqUser, id);
  }

  // ---- Review ----

  /**
   * Approves or rejects a request. Approval moves the days from reserved into
   * used; rejection returns them to the available pool.
   */
  static async reviewLeave(reqUser, id, { decision, note }) {
    const prismaClient = getPrisma();

    if (!canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You cannot review leave requests.', 403);
    }

    const record = await LeaveService.getRequestById(reqUser, id);
    if (record.status !== 'PENDING') {
      throw new AppError(
        AppErrorCodes.CONFLICT,
        `This request has already been ${record.status.toLowerCase()}.`,
        409
      );
    }

    const nextStatus = decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';

    await prismaClient.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        'UPDATE leaves SET status = ?, approverId = ?, approverNote = ?, updatedAt = NOW() WHERE id = ?',
        nextStatus, reqUser.id, note || null, id
      );

      const typeRow = await tx.$queryRawUnsafe(
        'SELECT id FROM leave_types WHERE name = ? LIMIT 1',
        record.type
      );
      if (typeRow.length) {
        const year = new Date(record.startDate).getFullYear();
        const holidaySet = await loadHolidaySet(tx);
        const days = computeLeaveDays(record, holidaySet);

        if (nextStatus === 'APPROVED') {
          await tx.$executeRawUnsafe(
            `UPDATE leave_balances
             SET usedBalance = usedBalance + ?,
                 reservedBalance = GREATEST(0, reservedBalance - ?),
                 availableBalance = GREATEST(0, openingBalance - usedBalance - reservedBalance),
                 updatedAt = NOW()
             WHERE employeeId = ? AND leaveTypeId = ? AND year = ?`,
            days, days, record.employeeId, typeRow[0].id, year
          );
        } else {
          await tx.$executeRawUnsafe(
            `UPDATE leave_balances
             SET reservedBalance = GREATEST(0, reservedBalance - ?), updatedAt = NOW()
             WHERE employeeId = ? AND leaveTypeId = ? AND year = ?`,
            days, record.employeeId, typeRow[0].id, year
          );
        }
      }
    });

    logger.info('Leave reviewed', { leaveId: id, decision: nextStatus, by: reqUser.id });
    void NotificationService.notifyEmployee({
      employeeId: record.employeeId,
      title: `Leave Request ${nextStatus === 'APPROVED' ? 'Approved' : 'Rejected'}`,
      message: `Your leave request (${String(record.startDate).slice(0, 10)} to ${String(record.endDate).slice(0, 10)}) was ${nextStatus.toLowerCase()}.${note ? ` Note: ${note}` : ''}`,
      type: 'LEAVE',
      link: '/employee/leaves',
    });
    return LeaveService.getRequestById(reqUser, id);
  }

  // ---- Admin: manage types ----

  static async createLeaveType(reqUser, payload) {
    const prismaClient = getPrisma();
    const {
      name, displayName, description, code, classification = 'PAID', isHalfDayAllowed = false,
      annualEntitlementDays = 0, isUnlimited = false, appliesToBoardLevel = false,
    } = payload;

    const existing = await prismaClient.$queryRawUnsafe(
      'SELECT id FROM leave_types WHERE name = ? LIMIT 1',
      name
    );
    if (existing.length) {
      throw new AppError(AppErrorCodes.CONFLICT, 'A leave type with this name already exists.', 409);
    }

    const id = crypto.randomUUID();
    await prismaClient.$executeRawUnsafe(
      `INSERT INTO leave_types
         (id, name, displayName, description, code, classification, isHalfDayAllowed,
          annualEntitlementDays, isUnlimited, appliesToBoardLevel, isActive, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW(), NOW())`,
      id, name, displayName || name, description || null, code || null, classification,
      isHalfDayAllowed ? 1 : 0,
      Number(annualEntitlementDays) || 0,
      isUnlimited ? 1 : 0,
      appliesToBoardLevel ? 1 : 0
    );

    logger.info('Leave type created', { leaveTypeId: id, by: reqUser.id });
    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT id, name, displayName, description, code, classification, isHalfDayAllowed,
              annualEntitlementDays, isUnlimited, appliesToBoardLevel, isActive
       FROM leave_types WHERE id = ?`,
      id
    );
    return rows[0];
  }

  static async updateLeaveType(reqUser, id, payload) {
    const prismaClient = getPrisma();
    const existing = await prismaClient.$queryRawUnsafe(
      'SELECT id FROM leave_types WHERE id = ? LIMIT 1',
      id
    );
    if (!existing.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Leave type not found.', 404);
    }

    // Organisation-wide policy fields: the entitlement and the two exception
    // flags (unlimited, board-level) can be changed here.
    const allowed = [
      'displayName', 'description', 'code', 'classification', 'isHalfDayAllowed', 'isActive',
      'annualEntitlementDays', 'isUnlimited', 'appliesToBoardLevel',
    ];
    const booleanFields = ['isHalfDayAllowed', 'isActive', 'isUnlimited', 'appliesToBoardLevel'];
    const numericFields = ['annualEntitlementDays'];

    const sets = [];
    const params = [];
    for (const key of allowed) {
      if (payload[key] !== undefined) {
        sets.push(`${key} = ?`);
        let value = payload[key];
        if (booleanFields.includes(key)) value = value ? 1 : 0;
        if (numericFields.includes(key)) value = Number(value) || 0;
        params.push(value);
      }
    }
    if (!sets.length) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'No updatable fields supplied.', 400);
    }

    await prismaClient.$executeRawUnsafe(
      `UPDATE leave_types SET ${sets.join(', ')}, updatedAt = NOW() WHERE id = ?`,
      ...params, id
    );

    logger.info('Leave type updated', { leaveTypeId: id, by: reqUser.id });
    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT id, name, displayName, description, code, classification, isHalfDayAllowed,
              annualEntitlementDays, isUnlimited, appliesToBoardLevel, isActive
       FROM leave_types WHERE id = ?`,
      id
    );
    return rows[0];
  }

  static async deleteLeaveType(reqUser, id) {
    const prismaClient = getPrisma();
    const existing = await prismaClient.$queryRawUnsafe(
      'SELECT id, name FROM leave_types WHERE id = ? LIMIT 1',
      id
    );
    if (!existing.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Leave type not found.', 404);
    }
    // Soft-deactivate so existing leave balances & historical requests stay intact.
    await prismaClient.$executeRawUnsafe(
      'UPDATE leave_types SET isActive = 0, updatedAt = NOW() WHERE id = ?',
      id
    );
    logger.info('Leave type deactivated', { leaveTypeId: id, name: existing[0].name, by: reqUser.id });
    return { id: String(id), isActive: false };
  }

  /**
   * Year-End Carry-Forward: rolls unused paid leave from `fromYear` into
   * `toYear`, capped at `maxCarryForward` days per leave type.
   */
  static async runYearEndCarryForward(reqUser, { fromYear, toYear, maxCarryForward = 15 }) {
    if (!canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to run year-end carry-forward.', 403);
    }
    const fy = Number(fromYear);
    const ty = Number(toYear);
    const cap = Math.max(0, Number(maxCarryForward) || 0);
    if (!fy || !ty || ty <= fy) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Valid fromYear and toYear (toYear > fromYear) are required.', 400);
    }
    const prismaClient = getPrisma();
    const prevRows = await prismaClient.$queryRawUnsafe(
      `SELECT lb.employeeId, lb.leaveTypeId, lb.availableBalance
       FROM leave_balances lb
       JOIN leave_types lt ON BINARY lt.id = BINARY lb.leaveTypeId
       WHERE lb.year = ? AND lb.availableBalance > 0 AND lt.isActive = 1 AND lt.classification = 'PAID'`,
      fy
    );
    let updatedCount = 0;
    let totalDaysCarried = 0;
    for (const row of prevRows || []) {
      const carry = Math.min(Number(row.availableBalance) || 0, cap);
      if (carry <= 0) continue;
      const existingNext = await prismaClient.$queryRawUnsafe(
        'SELECT id FROM leave_balances WHERE employeeId = ? AND leaveTypeId = ? AND year = ? LIMIT 1',
        row.employeeId, row.leaveTypeId, ty
      );
      if (existingNext && existingNext.length) {
        await prismaClient.$executeRawUnsafe(
          `UPDATE leave_balances
           SET openingBalance = openingBalance + ?, availableBalance = availableBalance + ?, updatedAt = NOW()
           WHERE id = ?`,
          carry, carry, existingNext[0].id
        );
      } else {
        await prismaClient.$executeRawUnsafe(
          `INSERT INTO leave_balances (employeeId, leaveTypeId, year, openingBalance, usedBalance, reservedBalance, availableBalance, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, 0, 0, ?, NOW(), NOW())`,
          row.employeeId, row.leaveTypeId, ty, carry, carry
        );
      }
      updatedCount += 1;
      totalDaysCarried += carry;
    }
    logger.info('Year-end carry-forward completed', { fromYear: fy, toYear: ty, cap, updatedCount, totalDaysCarried, by: reqUser.id });
    return { fromYear: fy, toYear: ty, maxCarryForward: cap, recordsUpdated: updatedCount, totalDaysCarried };
  }

  // ---- Route-facing aliases ----
  // The route layer uses create/cancel/approve naming; the implementations above
  // use apply/review naming. Both point at the same functions.

  static async createRequest(reqUser, payload) {
    return LeaveService.applyLeave(reqUser, payload);
  }

  static async cancelRequest(reqUser, id) {
    return LeaveService.cancelLeave(reqUser, id);
  }

  static async getRequestDetail(reqUser, id) {
    return LeaveService.getRequestById(reqUser, id);
  }

  static async getEmployeeBalances(reqUser, employeeId) {
    const prismaClient = getPrisma();
    const year = new Date().getFullYear();
    return LeaveService.getBalances(prismaClient, employeeId, year);
  }

  static async getAllLeaveTypes(reqUser) {
    return LeaveService.listLeaveTypes(reqUser);
  }

  // ---- Probation ----

  /**
   * HR/Super-Admin view: every active employee currently in their 6-month
   * probation window, with the date it ends and days remaining. Powers the
   * "Probation" tile and panel on the HR dashboard.
   */
  static async getProbationSummary(reqUser) {
    if (!canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view probation data.', 403);
    }
    const prismaClient = getPrisma();
    const rows = await prismaClient.$queryRawUnsafe(
      'SELECT e.id, e.employeeCode, e.name, e.designation, e.joiningDate FROM employees e WHERE e.isActive = 1 ORDER BY e.joiningDate DESC'
    );
    const now = new Date();
    const employees = (rows || [])
      .map((r) => {
        const st = probationStatus(r.joiningDate);
        if (!st.inProbation) return null;
        const daysRemaining = Math.max(0, Math.ceil((new Date(st.probationEnds) - now) / 86400000));
        return {
          employeeId: String(r.id),
          employeeCode: r.employeeCode,
          name: r.name,
          designation: r.designation,
          joiningDate: r.joiningDate ? new Date(r.joiningDate).toISOString().slice(0, 10) : null,
          probationEnds: st.probationEnds,
          daysRemaining,
        };
      })
      .filter(Boolean);
    return { inProbation: employees.length, employees };
  }

  /**
   * Self view: the calling employee's own probation status. Drives the
   * banner on the employee dashboard.
   */
  static async getMyProbationStatus(reqUser) {
    const prismaClient = getPrisma();
    const rows = await prismaClient.$queryRawUnsafe(
      'SELECT joiningDate FROM employees WHERE userId = ? LIMIT 1',
      reqUser.id
    );
    if (!rows.length) return { inProbation: false, probationEnds: null, daysRemaining: 0 };
    const st = probationStatus(rows[0].joiningDate);
    return {
      inProbation: st.inProbation,
      probationEnds: st.probationEnds,
      daysRemaining: st.inProbation ? Math.max(0, Math.ceil((new Date(st.probationEnds) - new Date()) / 86400000)) : 0,
    };
  }

  // Initialize per-year balances for an employee from each leave type's
  // configured annual entitlement. Entitlements are set organisation-wide on
  // the leave type itself (annualEntitlementDays); unlimited leave types
  // (board-level members) are not given a numeric balance, and board-level
  // employees get those unlimited types instead.
  static async initializeBalances(reqUser, employeeId, year) {
    const prismaClient = getPrisma();

    const emp = await prismaClient.$queryRawUnsafe(
      'SELECT id, name, designation FROM employees WHERE id = ? LIMIT 1',
      employeeId
    );
    if (!emp.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found.', 404);
    }
    const isBoardLevel = LeaveService.isBoardLevel(emp[0]);

    const targetYear = Number(year) || new Date().getFullYear();
    const types = await prismaClient.$queryRawUnsafe(
      'SELECT id, annualEntitlementDays, isUnlimited, appliesToBoardLevel FROM leave_types WHERE isActive = 1'
    );
    if (!types.length) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'No active leave types configured.', 400);
    }

    let created = 0;
    let skippedUnlimited = 0;
    for (const t of types) {
      const existing = await prismaClient.$queryRawUnsafe(
        'SELECT id FROM leave_balances WHERE employeeId = ? AND leaveTypeId = ? AND year = ? LIMIT 1',
        employeeId, t.id, targetYear
      );
      if (existing.length) continue;

      // Unlimited types get no ledger row: they have no cap, so a balance
      // number would be meaningless. The UI treats "unlimited" separately.
      if (Number(t.isUnlimited) === 1 && !Number(t.appliesToBoardLevel)) {
        skippedUnlimited += 1;
        continue;
      }

      const opening = Number(t.annualEntitlementDays || 0);
      await prismaClient.$executeRawUnsafe(
        `INSERT INTO leave_balances
           (id, employeeId, leaveTypeId, openingBalance, accruedBalance, usedBalance, reservedBalance, availableBalance, year, lastAccruedAt, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, 0.00, 0.00, 0.00, ?, ?, NOW(), NOW(), NOW())`,
        crypto.randomUUID(), employeeId, t.id, opening, opening, targetYear
      );
      created += 1;
    }

    logger.info('Leave balances initialised', { employeeId, targetYear, created, skippedUnlimited, by: reqUser.id });
    return { employeeId, year: targetYear, created, skippedUnlimited, isBoardLevel };
  }

  // Configures only the specific leave types given (ids or names) for one
  // employee at provisioning time: a leave_balances row is what marks a type
  // as "configured" for that employee (the dashboard and apply-leave screens
  // both key off it), so seeding it here means the employee immediately sees
  // — and can apply — only the types HR checked. Unlimited types carry no
  // numeric ledger row (matches initializeBalances). Idempotent: existing
  // rows are skipped. Shared by both create paths (/employees and
  // /admin-users) so they can't drift apart.
  static async seedLeaveTypesForEmployee(employeeId, typeKeys, year) {
    const prismaClient = getPrisma();
    const empId = Number(employeeId);
    if (!empId) return 0;
    const targetYear = Number(year) || new Date().getFullYear();

    // Probation policy: every new joiner is in probation and may apply for
    // ONLY Probation Leave, so a PROBATION balance row is always seeded for
    // them even when HR checked no types in the creation form. (Rows for the
    // checked types are also seeded; they simply can't be applied until
    // probation ends — the gate is in applyLeave, not here.)
    const keys = Array.isArray(typeKeys) ? typeKeys.slice() : [];
    if (!keys.some((k) => String(k).toUpperCase() === 'PROBATION')) keys.push('PROBATION');
    if (keys.length === 0) keys.push('PROBATION');
    const effectiveKeys = keys;

    let created = 0;
    for (const key of effectiveKeys) {
      const typeRow = await prismaClient.$queryRawUnsafe(
        'SELECT id, annualEntitlementDays, isUnlimited FROM leave_types WHERE id = ? OR name = ? LIMIT 1',
        key,
        key
      );
      if (!typeRow.length) continue;
      const t = typeRow[0];
      if (Number(t.isUnlimited) === 1) continue; // unlimited: no ledger row
      const exists = await prismaClient.$queryRawUnsafe(
        'SELECT id FROM leave_balances WHERE employeeId = ? AND leaveTypeId = ? AND year = ? LIMIT 1',
        empId,
        t.id,
        targetYear
      );
      if (exists.length) continue;
      const opening = Number(t.annualEntitlementDays || 0);
      await prismaClient.$executeRawUnsafe(
        `INSERT INTO leave_balances
           (id, employeeId, leaveTypeId, openingBalance, accruedBalance, usedBalance, reservedBalance, availableBalance, year, lastAccruedAt, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, 0.00, 0.00, 0.00, ?, ?, NOW(), NOW(), NOW())`,
        crypto.randomUUID(),
        empId,
        t.id,
        opening,
        opening,
        targetYear
      );
      created += 1;
    }
    return created;
  }

  // Annual population: give every active employee their year's balances from
  // the organisation-wide leave policy in one run. This is the "configure
  // system widely" action — a single call covers the whole organisation.
  static async populateYearlyForAll(reqUser, year) {
    if (!canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'Only HR Admin or Super Admin can populate leave balances.', 403);
    }
    const prismaClient = getPrisma();
    const targetYear = Number(year) || new Date().getFullYear();

    const employees = await prismaClient.$queryRawUnsafe(
      'SELECT id FROM employees WHERE isActive = 1'
    );
    let processed = 0;
    let failed = 0;
    for (const emp of employees) {
      try {
        await LeaveService.initializeBalances(reqUser, emp.id, targetYear);
        processed += 1;
      } catch {
        failed += 1;
      }
    }

    logger.info('Yearly leave balances populated', { targetYear, processed, failed, by: reqUser.id });
    return { year: targetYear, employees: employees.length, processed, failed };
  }

  // Monthly accrual now distributes a monthly share of the annual entitlement
  // across the year, rather than being a no-op.
  // Populates the yearly balances for every active employee at once. This is
  // the "configure the system widely" action: entitlements are set on the
  static async processMonthlyAccrual(reqUser, year, month) {
    const prismaClient = getPrisma();
    const targetYear = Number(year) || new Date().getFullYear();
    const targetMonth = Number(month) || new Date().getMonth() + 1;

    const types = await prismaClient.$queryRawUnsafe(
      'SELECT id, annualEntitlementDays, isUnlimited FROM leave_types WHERE isActive = 1'
    );
    let accrued = 0;
    for (const t of types) {
      if (Number(t.isUnlimited) === 1) continue; // unlimited types have no accrual
      const monthlyShare = (Number(t.annualEntitlementDays || 0) / 12).toFixed(2);
      const affected = await prismaClient.$executeRawUnsafe(
        `UPDATE leave_balances
           SET accruedBalance = accruedBalance + ?, availableBalance = availableBalance + ?
           WHERE leaveTypeId = ? AND year = ?`,
        monthlyShare, monthlyShare, t.id, targetYear
      );
      accrued += Number(affected);
    }

    logger.info('Monthly accrual processed', { targetYear, targetMonth, rowsUpdated: accrued, by: reqUser.id });
    return { year: targetYear, month: targetMonth, rowsUpdated: accrued };
  }

  // Board-level designation check. The live employees table has no dedicated
  // "level" column, so board-level membership is inferred from the employee's
  // designation string (CEO, C-suite, board titles). The designation value
  // shown on the employee record is authoritative.
  static isBoardLevel(empRow) {
    const BOARD_TOKENS = ['ceo', 'cto', 'cfo', 'coo', 'chairman', 'founder', 'partner', 'director'];
    const desig = String(empRow.designation || '').toLowerCase();
    return BOARD_TOKENS.some((token) => desig.includes(token));
  }

  static async seedLeaveTypesForEmployee(employeeId, typeKeys) {
    if (!Array.isArray(typeKeys) || !typeKeys.length) return 0;
    const prismaClient = getPrisma();
    const empRow = await prismaClient.$queryRawUnsafe(
      'SELECT id FROM employees WHERE id = ? LIMIT 1',
      employeeId
    );
    if (!empRow || !empRow.length) return 0;
    const empId = Number(empRow[0].id);
    const year = new Date().getFullYear();
    let count = 0;
    for (const typeKey of typeKeys) {
      const typeRow = await prismaClient.$queryRawUnsafe(
        'SELECT id, annualEntitlementDays, isUnlimited FROM leave_types WHERE id = ? OR name = ? LIMIT 1',
        typeKey, typeKey
      );
      if (!typeRow.length) continue;
      const t = typeRow[0];
      if (Number(t.isUnlimited) === 1) continue;
      const exists = await prismaClient.$queryRawUnsafe(
        'SELECT id FROM leave_balances WHERE employeeId = ? AND leaveTypeId = ? AND year = ? LIMIT 1',
        empId, t.id, year
      );
      if (exists.length) continue;
      const opening = Number(t.annualEntitlementDays || 0);
      await prismaClient.$executeRawUnsafe(
        `INSERT INTO leave_balances
           (id, employeeId, leaveTypeId, openingBalance, accruedBalance, usedBalance, reservedBalance, availableBalance, year, lastAccruedAt, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, 0.00, 0.00, 0.00, ?, ?, NOW(), NOW(), NOW())`,
        require('crypto').randomUUID(), empId, t.id, opening, opening, year
      );
      count += 1;
    }
    return count;
  }

  static async approveRequest(reqUser, id, comment) {
    return LeaveService.reviewLeave(reqUser, id, { decision: 'APPROVE', note: comment });
  }

  static async rejectRequest(reqUser, id, comment) {
    return LeaveService.reviewLeave(reqUser, id, { decision: 'REJECT', note: comment });
  }

  /**
   * Adjust an employee's leave balance for mid-year / FY-end cutover so HR can
   * record leaves already taken earlier in the financial year and set the
   * exact remaining balance.
   */
  static async adjustBalance(reqUser, { employeeId, leaveTypeId, year, openingBalance, usedBalance, reason }) {
    if (![Role.SUPER_ADMIN, Role.HR_ADMIN].includes(reqUser.role)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'Only HR Admin or Super Admin can adjust leave balances.', 403);
    }
    if (!employeeId || !leaveTypeId) {
      throw new AppError(AppErrorCodes.INVALID_INPUT, 'Employee and leave type are required.', 400);
    }

    const prismaClient = getPrisma();
    const empId = await resolveEmployeeId(prismaClient, reqUser, employeeId);
    const yr = Number(year) || new Date().getFullYear();

    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT id, openingBalance, accruedBalance, usedBalance, reservedBalance, availableBalance
       FROM leave_balances
       WHERE employeeId = ? AND leaveTypeId = ? AND year = ?
       LIMIT 1`,
      empId,
      String(leaveTypeId),
      yr
    );

    const existing = rows && rows.length ? rows[0] : null;
    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const newOpening = openingBalance !== undefined
      ? Math.max(0, round2(openingBalance))
      : round2(existing?.openingBalance ?? 0);
    const newUsed = usedBalance !== undefined
      ? Math.max(0, round2(usedBalance))
      : round2(existing?.usedBalance ?? 0);
    const accrued = round2(existing?.accruedBalance ?? 0);
    const reserved = round2(existing?.reservedBalance ?? 0);
    const newAvailable = Math.max(0, round2(newOpening + accrued - newUsed - reserved));

    if (existing) {
      await prismaClient.$executeRawUnsafe(
        `UPDATE leave_balances
         SET openingBalance = ?, usedBalance = ?, availableBalance = ?, updatedAt = NOW()
         WHERE id = ?`,
        newOpening,
        newUsed,
        newAvailable,
        existing.id
      );
    } else {
      await prismaClient.$executeRawUnsafe(
        `INSERT INTO leave_balances
           (id, employeeId, leaveTypeId, openingBalance, accruedBalance, usedBalance, reservedBalance, availableBalance, year, lastAccruedAt, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, 0.00, ?, 0.00, ?, ?, NOW(), NOW(), NOW())`,
        require('crypto').randomUUID(),
        empId,
        String(leaveTypeId),
        newOpening,
        newUsed,
        newAvailable,
        yr
      );
    }

    try {
      await prismaClient.auditLog.create({
        data: {
          actorId: String(reqUser.id),
          actorRole: reqUser.role,
          action: 'ADJUST_LEAVE_BALANCE',
          entityType: 'LeaveBalance',
          entityId: `${empId}:${leaveTypeId}:${yr}`,
          metadata: JSON.stringify({
            employeeId: empId,
            leaveTypeId,
            year: yr,
            previous: existing ? { openingBalance: existing.openingBalance, usedBalance: existing.usedBalance, availableBalance: existing.availableBalance } : null,
            next: { openingBalance: newOpening, usedBalance: newUsed, availableBalance: newAvailable },
            reason: reason || null,
          }),
        },
      });
    } catch { /* audit_logs table is optional */ }

    logger.info('Leave balance adjusted', { employeeId: empId, leaveTypeId, year: yr, newOpening, newUsed, newAvailable, by: reqUser.id });

    return {
      employeeId: String(empId),
      leaveTypeId: String(leaveTypeId),
      year: yr,
      openingBalance: newOpening,
      usedBalance: newUsed,
      availableBalance: newAvailable,
    };
  }
}

module.exports = { LeaveService, resolveEmployeeId };
