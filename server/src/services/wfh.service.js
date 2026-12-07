const { PrismaClient } = require('@prisma/client');
const crypto = require('crypto');
const { AppError, AppErrorCodes } = require('../errors/AppError');
const { Role } = require('../types/index');
const { NotificationService } = require('./notification.service');
const { moduleLogger } = require('../utils/logger');
const logger = moduleLogger('services.wfh.service');

let wfhSchemaReady = null;
function ensureWfhSchema(prismaClient) {
  if (wfhSchemaReady) return wfhSchemaReady;
  wfhSchemaReady = (async () => {
    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT COUNT(*) AS c FROM information_schema.COLUMNS
       WHERE LOWER(TABLE_NAME) = LOWER('wfh_requests') AND LOWER(COLUMN_NAME) = LOWER('isHalfDay')`
    );
    const exists = Number(rows?.[0]?.c ?? rows?.[0]?.['COUNT(*)'] ?? 0) > 0;
    if (!exists) {
      await prismaClient.$executeRawUnsafe('ALTER TABLE wfh_requests ADD COLUMN isHalfDay TINYINT(1) NOT NULL DEFAULT 0');
      logger.warn('Ensured missing wfh_requests.isHalfDay column');
    }
  })().catch((err) => {
    wfhSchemaReady = null;
    throw err;
  });
  return wfhSchemaReady;
}

let prismaInstance;

function getPrisma() {
  if (!prismaInstance) {
    const { PrismaClient } = require('@prisma/client');
    prismaInstance = new PrismaClient();
  }
  return prismaInstance;
}

const PAGE_SIZE = 20;

// The live DB has no `employee_profiles` rows — employees live in the
// `employees` table, keyed off users.id. Raw SQL mirrors the comp-off
// module's resolveEmployeeId so WFH and comp-off never disagree about who
// an employee "is".
const resolveEmpSql = 'SELECT id, employeeCode, name, worksSaturday, managerId FROM employees WHERE userId = ? LIMIT 1';

// Serialize a stored datetime(3) to its IST "YYYY-MM-DD" so the client's
// date rendering (which expects a day key) works.
function istDayKey(value) {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value).slice(0, 10);
  return new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

class WFHService {
  static async resolveEmployee(reqUser) {
    const prismaClient = getPrisma();
    const rows = await prismaClient.$queryRawUnsafe(resolveEmpSql, reqUser.id);
    if (!rows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee profile not found.', 404);
    }
    const nameParts = String(rows[0].name || '').trim().split(/\s+/);
    return {
      id: Number(rows[0].id),
      employeeCode: rows[0].employeeCode,
      name: rows[0].name,
      firstName: nameParts[0] || '',
      lastName: nameParts.slice(1).join(' '),
      worksSaturday: Boolean(rows[0].worksSaturday),
      managerId: rows[0].managerId ? Number(rows[0].managerId) : null,
    };
  }

  static async create(reqUser, data) {
    const prismaClient = getPrisma();
    await ensureWfhSchema(prismaClient);
    const profile = await this.resolveEmployee(reqUser);

    const startDate = new Date(data.requestDate + 'T00:00:00+05:30'); // parse in IST
    if (Number.isNaN(startDate.getTime())) {
      throw new AppError(AppErrorCodes.INVALID_INPUT, 'A valid WFH start date is required.', 400);
    }
    const endDateStr = data.endDate && String(data.endDate).trim() ? String(data.endDate).trim() : data.requestDate;
    const endDate = new Date(endDateStr + 'T00:00:00+05:30');
    if (Number.isNaN(endDate.getTime())) {
      throw new AppError(AppErrorCodes.INVALID_INPUT, 'A valid WFH end date is required.', 400);
    }
    if (endDate < startDate) {
      throw new AppError(AppErrorCodes.INVALID_INPUT, 'To Date cannot be before From Date.', 400);
    }

    // Validate: WFH is open for TODAY and FUTURE dates (past days blocked),
    // up to 3 months in advance.
    const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
    const todayKey = istNow.toISOString().slice(0, 10);
    const todayStart = new Date(todayKey + 'T00:00:00+05:30');

    if (startDate < todayStart) {
      throw new AppError(
        AppErrorCodes.INVALID_INPUT,
        'WFH can only be requested for today or a future date (past days are not allowed).',
        400
      );
    }

    const maxAllowed = new Date(todayStart);
    maxAllowed.setMonth(maxAllowed.getMonth() + 3);
    if (endDate > maxAllowed) {
      throw new AppError(
        AppErrorCodes.INVALID_INPUT,
        'WFH can be requested up to 3 months in advance only.',
        400
      );
    }

    const startKey = istDayKey(startDate);
    const endKey = istDayKey(endDate);
    const dates = [];
    const cursor = new Date(`${startKey}T00:00:00Z`);
    const endUtc = new Date(`${endKey}T00:00:00Z`);
    while (cursor <= endUtc) {
      dates.push(cursor.toISOString().slice(0, 10));
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      if (dates.length > 31) {
        throw new AppError(AppErrorCodes.INVALID_INPUT, 'A single WFH request cannot exceed 31 days.', 400);
      }
    }

    const isHalfDay = dates.length === 1 ? Boolean(data.isHalfDay) : false;
    const createdRows = [];
    const skippedDates = [];

    for (const dKey of dates) {
      const dObj = new Date(`${dKey}T00:00:00+05:30`);
      const existing = await prismaClient.$queryRawUnsafe(
        `SELECT id FROM wfh_requests
         WHERE employeeId = ? AND requestDate = ? AND status IN ('PENDING', 'APPROVED')
         LIMIT 1`,
        profile.id,
        dObj
      );
      if (existing.length) {
        skippedDates.push(dKey);
        continue;
      }

      await prismaClient.$executeRawUnsafe(
        `INSERT INTO wfh_requests (employeeId, requestDate, isHalfDay, reason, status, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, 'PENDING', NOW(3), NOW(3))`,
        profile.id,
        dObj,
        isHalfDay ? 1 : 0,
        data.reason
      );

      const inserted = await prismaClient.$queryRawUnsafe(
        'SELECT id, requestDate FROM wfh_requests WHERE employeeId = ? AND requestDate = ? ORDER BY id DESC LIMIT 1',
        profile.id,
        dObj
      );
      createdRows.push({
        id: inserted.length ? String(inserted[0].id) : '',
        requestDate: dKey,
      });
    }

    if (createdRows.length === 0) {
      throw new AppError(AppErrorCodes.CONFLICT, 'A WFH request already exists for the selected date(s).', 409);
    }

    const totalDays = isHalfDay ? 0.5 : createdRows.length;
    const dateLabel = createdRows.length === 1 ? createdRows[0].requestDate : `${createdRows[0].requestDate} to ${createdRows[createdRows.length - 1].requestDate}`;

    try {
      await prismaClient.auditLog.create({
        data: {
          actorId: String(reqUser.id),
          actorRole: reqUser.role,
          action: 'CREATE_WFH_REQUEST',
          entityType: 'WFHRequest',
          entityId: createdRows[0].id || String(profile.id),
          metadata: JSON.stringify({ employeeId: profile.id, startDate: startKey, endDate: endKey, totalDays, isHalfDay }),
        },
      });
    } catch { /* audit_logs table is optional on legacy DB */ }

    logger.info('WFH request created', { employeeId: profile.id, dateLabel, totalDays, isHalfDay, by: reqUser.id });

    // Notify the reporting manager + HR Admins (email + in-app notification).
    try {
      const { notifyForApproval } = require('./notify.service');
      await notifyForApproval({
        actorUserId: reqUser.id,
        subject: `New WFH request (${totalDays} day${totalDays === 1 ? '' : 's'})`,
        details: [
          `Date(s): ${dateLabel}`,
          `Duration: ${isHalfDay ? 'Half Day (0.5 day)' : `${totalDays} Full Day${totalDays === 1 ? '' : 's'}`}`,
          `Reason: ${data.reason || '—'}`,
        ],
        reviewPath: '/hr/wfh',
      });
    } catch (notifyErr) {
      logger.warn('WFH approval notice failed', { employeeId: profile.id, error: notifyErr.message });
    }

    // In-app notifications to Reporting Manager + HR Admins
    try {
      const hrUsers = await prismaClient.$queryRawUnsafe(
        "SELECT id FROM users WHERE role IN ('HR_ADMIN', 'SUPER_ADMIN') AND isActive = 1"
      );
      const targetUserIds = new Set((hrUsers || []).map((u) => Number(u.id)));
      if (profile.managerId) {
        const mgr = await prismaClient.$queryRawUnsafe(
          'SELECT userId FROM employees WHERE id = ? LIMIT 1',
          profile.managerId
        );
        if (mgr?.[0]?.userId) targetUserIds.add(Number(mgr[0].userId));
      }
      targetUserIds.delete(Number(reqUser.id));
      for (const uid of targetUserIds) {
        void NotificationService.notifyUser({
          userId: uid,
          title: `WFH Request — ${profile.name || profile.employeeCode}`,
          message: `${profile.name || profile.employeeCode} applied for ${totalDays} day(s) WFH (${dateLabel}).`,
          type: 'WFH',
          link: '/hr/wfh',
        });
      }
    } catch { /* best effort */ }

    return {
      id: createdRows[0].id,
      requestDate: createdRows[0].requestDate,
      isHalfDay,
      reason: data.reason,
      status: 'PENDING',
      createdCount: createdRows.length,
      totalDays,
      skippedDates,
      createdAt: new Date().toISOString(),
    };
  }

  static async cancel(reqUser, requestId) {
    const prismaClient = getPrisma();
    const profile = await this.resolveEmployee(reqUser);

    const request = await prismaClient.$queryRawUnsafe(
      'SELECT id, status FROM wfh_requests WHERE id = ? LIMIT 1',
      Number(requestId)
    );
    if (!request.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'WFH request not found.', 404);
    }
    if (Number(request[0].id) !== profile.id) {
      // Re-verify ownership against the full row.
      const full = await prismaClient.$queryRawUnsafe(
        'SELECT employeeId FROM wfh_requests WHERE id = ? LIMIT 1',
        Number(requestId)
      );
      if (Number(full[0].employeeId) !== profile.id) {
        throw new AppError(AppErrorCodes.FORBIDDEN, 'You can only cancel your own requests.', 403);
      }
    }

    const status = String(request[0].status).toUpperCase();
    if (status !== 'PENDING') {
      throw new AppError(AppErrorCodes.CONFLICT, `Cannot cancel a ${status.toLowerCase()} request.`, 409);
    }

    await prismaClient.$executeRawUnsafe(
      'UPDATE wfh_requests SET status = ?, updatedAt = NOW(3) WHERE id = ?',
      'CANCELLED',
      Number(requestId)
    );

    await prismaClient.auditLog.create({
      data: {
        actorId: String(reqUser.id),
        actorRole: reqUser.role,
        action: 'CANCEL_WFH_REQUEST',
        entityType: 'WFHRequest',
        entityId: String(requestId),
      },
    });

    logger.info('WFH request cancelled', { requestId, employeeId: profile.id });

    return { id: String(requestId), status: 'CANCELLED' };
  }

  static async listMyRequests(reqUser, { page = 1 }) {
    const prismaClient = getPrisma();
    await ensureWfhSchema(prismaClient);
    const profile = await this.resolveEmployee(reqUser);

    const safePage = Math.max(1, Number(page) || 1);
    const skip = (safePage - 1) * PAGE_SIZE;

    const [rows, countRows] = await Promise.all([
      prismaClient.$queryRawUnsafe(
        `SELECT id, requestDate, isHalfDay, reason, status, reviewComment, reviewedAt, createdAt
         FROM wfh_requests WHERE employeeId = ?
         ORDER BY requestDate DESC
         LIMIT ? OFFSET ?`,
        profile.id,
        PAGE_SIZE,
        skip
      ),
      prismaClient.$queryRawUnsafe(
        'SELECT CAST(COUNT(*) AS SIGNED) AS total FROM wfh_requests WHERE employeeId = ?',
        profile.id
      ),
    ]);

    const total = Number(countRows[0]?.total || 0);
    const pages = Math.ceil(total / PAGE_SIZE) || 1;

    return {
      requests: (rows || []).map((r) => ({
        id: String(r.id),
        requestDate: istDayKey(r.requestDate),
        isHalfDay: Boolean(r.isHalfDay),
        reason: r.reason,
        status: r.status,
        reviewComment: r.reviewComment || null,
        reviewedAt: r.reviewedAt,
        createdAt: r.createdAt,
      })),
      pagination: { page: safePage, pageSize: PAGE_SIZE, total, pages },
    };
  }

  static async listPending(reqUser) {
    if (![Role.SUPER_ADMIN, Role.HR_ADMIN].includes(reqUser.role)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You cannot view pending WFH requests.', 403);
    }

    const prismaClient = getPrisma();
    await ensureWfhSchema(prismaClient);
    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT w.id, w.employeeId, w.requestDate, w.isHalfDay, w.reason, w.status, w.createdAt,
              e.employeeCode, e.name AS employeeName, u.email AS employeeEmail
       FROM wfh_requests w
       LEFT JOIN employees e ON e.id = w.employeeId
       LEFT JOIN users u ON u.id = e.userId
       WHERE w.status = 'PENDING'
       ORDER BY w.requestDate ASC`
    );

    return (rows || []).map((r) => ({
      id: String(r.id),
      employeeId: String(r.employeeId),
      employeeName: r.employeeName || '',
      employeeCode: r.employeeCode || '',
      employeeEmail: r.employeeEmail || '',
      requestDate: istDayKey(r.requestDate),
      isHalfDay: Boolean(r.isHalfDay),
      reason: r.reason,
      status: r.status,
      createdAt: r.createdAt,
    }));
  }

  static async listAll(reqUser, { page = 1, status }) {
    if (![Role.SUPER_ADMIN, Role.HR_ADMIN].includes(reqUser.role)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You cannot view all WFH requests.', 403);
    }

    const prismaClient = getPrisma();
    await ensureWfhSchema(prismaClient);
    const safePage = Math.max(1, Number(page) || 1);
    const skip = (safePage - 1) * PAGE_SIZE;

    const whereParts = [];
    const params = [];
    if (status) {
      whereParts.push('w.status = ?');
      params.push(String(status).toUpperCase());
    }
    const whereClause = whereParts.length ? ' WHERE ' + whereParts.join(' AND ') : '';

    const [rows, countRows] = await Promise.all([
      prismaClient.$queryRawUnsafe(
        `SELECT w.id, w.employeeId, w.requestDate, w.isHalfDay, w.reason, w.status, w.reviewComment, w.reviewedAt, w.createdAt,
                e.employeeCode, e.name AS employeeName, u.email AS employeeEmail
         FROM wfh_requests w
         LEFT JOIN employees e ON e.id = w.employeeId
         LEFT JOIN users u ON u.id = e.userId
         ${whereClause}
         ORDER BY w.requestDate DESC
         LIMIT ? OFFSET ?`,
        ...params,
        PAGE_SIZE,
        skip
      ),
      prismaClient.$queryRawUnsafe(
        `SELECT CAST(COUNT(*) AS SIGNED) AS total FROM wfh_requests w ${whereClause}`,
        ...params
      ),
    ]);

    const total = Number(countRows[0]?.total || 0);
    const pages = Math.ceil(total / PAGE_SIZE) || 1;

    return {
      requests: (rows || []).map((r) => ({
        id: String(r.id),
        employeeId: String(r.employeeId),
        employeeName: r.employeeName || '',
        employeeCode: r.employeeCode || '',
        employeeEmail: r.employeeEmail || '',
        requestDate: istDayKey(r.requestDate),
        isHalfDay: Boolean(r.isHalfDay),
        reason: r.reason,
        status: r.status,
        reviewComment: r.reviewComment || null,
        reviewedAt: r.reviewedAt,
        createdAt: r.createdAt,
      })),
      pagination: { page: safePage, pageSize: PAGE_SIZE, total, pages },
    };
  }

  static async reviewBase(reqUser, requestId, reviewComment) {
    if (![Role.SUPER_ADMIN, Role.HR_ADMIN].includes(reqUser.role)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to review WFH requests.', 403);
    }
    const prismaClient = getPrisma();
    await ensureWfhSchema(prismaClient);
    const request = await prismaClient.$queryRawUnsafe(
      'SELECT id, employeeId, requestDate, isHalfDay, status FROM wfh_requests WHERE id = ? LIMIT 1',
      Number(requestId)
    );
    if (!request.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'WFH request not found.', 404);
    }
    const reqRow = request[0];
    const currentStatus = String(reqRow.status).toUpperCase();
    if (currentStatus !== 'PENDING') {
      throw new AppError(AppErrorCodes.CONFLICT, `Request is already ${currentStatus.toLowerCase()}.`, 409);
    }

    // HR cannot review their own request.
    const profile = await this.resolveEmployee(reqUser).catch(() => null);
    if (profile && Number(reqRow.employeeId) === profile.id) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You cannot review your own WFH request.', 403);
    }

    return { prismaClient, request: reqRow, reviewComment };
  }

  static async approve(reqUser, requestId, reviewComment) {
    const { prismaClient, request, reviewComment: comment } =
      await WFHService.reviewBase(reqUser, requestId, reviewComment);

    const now = new Date();
    const dayKey = istDayKey(request.requestDate);
    const isHalfDay = Boolean(request.isHalfDay);
    const earnedDays = isHalfDay ? 0.5 : 1;

    await prismaClient.$executeRawUnsafe(
      `UPDATE wfh_requests
       SET status = 'APPROVED', reviewedBy = ?, reviewedAt = ?, reviewComment = ?, updatedAt = NOW(3)
       WHERE id = ?`,
      Number(reqUser.id),
      now,
      comment || null,
      Number(request.id)
    );

    // Auto-credit Comp-Off ONLY when the approved WFH falls on a Holiday or
    // Weekly Off day (valid 3 months, FIFO lapse). Idempotent per (employeeId, sourceDate).
    let compOffCredited = 0;
    try {
      const empRows = await prismaClient.$queryRawUnsafe(
        'SELECT worksSaturday FROM employees WHERE id = ? LIMIT 1',
        Number(request.employeeId)
      );
      const worksSaturday = Boolean(empRows?.[0]?.worksSaturday);
      const dow = new Date(`${dayKey}T00:00:00Z`).getUTCDay(); // 0=Sun, 6=Sat
      const isWeeklyOff = dow === 0 || (dow === 6 && !worksSaturday);
      const holidayRows = await prismaClient.$queryRawUnsafe(
        'SELECT id FROM holidays WHERE date = ? LIMIT 1',
        dayKey
      );
      const isHoliday = Boolean(holidayRows && holidayRows.length);

      if (isWeeklyOff || isHoliday) {
        const existingCredit = await prismaClient.$queryRawUnsafe(
          'SELECT id FROM comp_off_credits WHERE employeeId = ? AND sourceDate = ? LIMIT 1',
          Number(request.employeeId),
          dayKey
        );
        if (!existingCredit || !existingCredit.length) {
          const exp = new Date(`${dayKey}T00:00:00Z`);
          exp.setUTCMonth(exp.getUTCMonth() + 3);
          const expiresAt = exp.toISOString().slice(0, 10);
          const creditId = crypto.randomUUID();
          await prismaClient.$executeRawUnsafe(
            `INSERT INTO comp_off_credits
               (id, employeeId, sourceDate, earnedDays, usedDays, status, expiresAt, reason, createdAt, updatedAt)
             VALUES (?, ?, ?, ?, 0, 'AVAILABLE', ?, ?, NOW(), NOW())`,
            creditId,
            Number(request.employeeId),
            dayKey,
            earnedDays,
            expiresAt,
            `Approved WFH on ${isHoliday ? 'Holiday' : 'Weekly Off'} (${isHalfDay ? 'Half Day' : 'Full Day'}) on ${dayKey}`
          );
          compOffCredited = earnedDays;
          logger.info('Comp-off auto-credited from approved WFH on off-day/holiday', { employeeId: request.employeeId, dayKey, earnedDays, expiresAt });
        }
      }
    } catch (creditErr) {
      logger.warn('Auto comp-off credit on WFH approval skipped', { requestId: request.id, error: creditErr.message });
    }

    try {
      await prismaClient.auditLog.create({
        data: {
          actorId: String(reqUser.id),
          actorRole: reqUser.role,
          action: 'APPROVE_WFH_REQUEST',
          entityType: 'WFHRequest',
          entityId: String(request.id),
          metadata: JSON.stringify({ employeeId: Number(request.employeeId), isHalfDay, compOffCredited, reviewComment: comment || null }),
        },
      });
    } catch { /* audit_logs table is optional on legacy DB */ }

    void NotificationService.notifyEmployee({
      employeeId: Number(request.employeeId),
      title: 'WFH Request Approved',
      message: compOffCredited > 0
        ? `Your ${isHalfDay ? 'Half Day' : 'Full Day'} WFH on ${dayKey} was approved. ${compOffCredited} day Comp-Off credited (valid for 3 months) and the day is open for punching.`
        : `Your ${isHalfDay ? 'Half Day' : 'Full Day'} WFH on ${dayKey} was approved. You can now punch in/out for ${dayKey} in Attendance.`,
      type: 'WFH',
      link: compOffCredited > 0 ? '/employee/comp-offs' : '/employee/attendance',
    });

    logger.info('WFH request approved', { requestId: request.id, reviewerId: reqUser.id, compOffCredited });
    return { id: String(request.id), status: 'APPROVED', compOffCredited };
  }

  static async reject(reqUser, requestId, reviewComment) {
    const { prismaClient, request, reviewComment: comment } =
      await WFHService.reviewBase(reqUser, requestId, reviewComment);

    const now = new Date();
    await prismaClient.$executeRawUnsafe(
      `UPDATE wfh_requests
       SET status = 'REJECTED', reviewedBy = ?, reviewedAt = ?, reviewComment = ?, updatedAt = NOW(3)
       WHERE id = ?`,
      Number(reqUser.id),
      now,
      comment || null,
      Number(request.id)
    );

    try {
      await prismaClient.auditLog.create({
        data: {
          actorId: String(reqUser.id),
          actorRole: reqUser.role,
          action: 'REJECT_WFH_REQUEST',
          entityType: 'WFHRequest',
          entityId: String(request.id),
        },
      });
    } catch { /* audit_logs table is optional on legacy DB */ }

    logger.info('WFH request rejected', { requestId: request.id, reviewerId: reqUser.id });
    void NotificationService.notifyEmployee({
      employeeId: Number(request.employeeId),
      title: 'WFH Request Rejected',
      message: `Your WFH request for ${istDayKey(request.requestDate)} was rejected.${comment ? ` Note: ${comment}` : ''}`,
      type: 'WFH',
      link: '/employee/wfh',
    });
    return { id: String(request.id), status: 'REJECTED' };
  }
}

module.exports = { WFHService };
