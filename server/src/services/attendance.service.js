const { AppError, AppErrorCodes } = require('../errors/AppError');
const { Role } = require('../types/index');
const { moduleLogger } = require('../utils/logger');
const logger = moduleLogger('services.attendance.service');

const PAGE_SIZE = 20;

// Standard working window: in by 09:30, out at 18:30, lunch break after
// 13:45. Used to classify matrix cells (late start -> FHDL, early end ->
// SHDL) and to detect off-day (weekend/holiday) punch-ins that earn a
// comp-off credit.
const STANDARD_IN = '09:30';
const STANDARD_OUT = '18:30';

const MANUAL_PUNCH_REASONS = {
  WFH_APPLIED_LATER: 'Work From Home (Applied Later)',
  BIOMETRIC_MISSED: 'Forgot to Punch / Biometric Issue',
  CLIENT_VISIT: 'Client / On-Site Visit',
  OFFICIAL_TRAVEL: 'Official Travel / Outdoor Duty',
  OTHER: 'Other',
};

class AttendanceService {
  static async ensureManualPunchColumns(prisma) {
    if (this._manualColsReady) return this._manualColsReady;
    this._manualColsReady = (async () => {
      if (typeof prisma.$queryRawUnsafe !== 'function' || typeof prisma.$executeRawUnsafe !== 'function') return;
      const cols = await prisma.$queryRawUnsafe(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = 'attendance_logs'`
      );
      const existing = new Set(
        (cols || []).map((c) => String(c.COLUMN_NAME ?? c.column_name ?? '').toLowerCase())
      );
      const addSafe = async (sql, label) => {
        try {
          await prisma.$executeRawUnsafe(sql);
          logger.warn(`Added missing attendance_logs.${label} column`);
        } catch (err) {
          if (!/Duplicate column/i.test(String(err?.message || ''))) throw err;
        }
      };
      if (!existing.has('manualreason')) {
        await addSafe('ALTER TABLE attendance_logs ADD COLUMN `manualReason` VARCHAR(100) NULL DEFAULT NULL', 'manualReason');
      }
      if (!existing.has('manualnote')) {
        await addSafe('ALTER TABLE attendance_logs ADD COLUMN `manualNote` VARCHAR(255) NULL DEFAULT NULL', 'manualNote');
      }
      if (!existing.has('appliedlater')) {
        await addSafe('ALTER TABLE attendance_logs ADD COLUMN `appliedLater` TINYINT(1) NOT NULL DEFAULT 0', 'appliedLater');
      }
    })().catch((err) => {
      this._manualColsReady = null;
      throw err;
    });
    return this._manualColsReady;
  }
  static canAccessAll(reqUser) {
    return [Role.SUPER_ADMIN, Role.HR_ADMIN].includes(reqUser.role);
  }

  static getPrisma() {
    const { PrismaClient } = require('@prisma/client');
    if (!this._prisma) {
      this._prisma = new PrismaClient();
    }
    return this._prisma;
  }

  static resetPrisma() {
    this._prisma = null;
  }

  static formatIstDate(value) {
    // The DB session runs at +05:30 (IST) and stores wall-clock punch times;
    // Prisma returns them as Dates whose UTC fields already equal that wall
    // clock. So the UTC representation IS the IST calendar date — no offset
    // to add (adding one double-shifts late-night punches into the next day).
    return new Date(value).toISOString().slice(0, 10);
  }

  /**
   * Month matrix: one row per employee, and for each day of the month the
   * earliest punch-in and latest punch-out times plus a status. This is the
   * data the Calendar view renders (Emp Code, Emp Name, 1..31 columns).
   */
  static async getMatrix(reqUser, { year, month }) {
    if (!this.canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view the attendance matrix.', 403);
    }

    const prisma = this.getPrisma();
    const { yearNum, monthNum, daysInMonth, rows } = await this.computeMatrix(prisma, {
      yearNum: Number(year),
      monthNum: Number(month),
      // All active employees (the HR view).
      employeeId: null,
    });

    return { year: yearNum, month: monthNum, daysInMonth, rows };
  }

  /**
   * Core matrix computation, shared by the HR multi-employee view (getMatrix)
   * and the employee's own single-row view (getMyMatrix). Pass `employeeId`
   * to restrict every query to one employee (the self view); pass `null` for
   * all active employees. This is why an employee can build their own matrix
   * without the HR/Super-Admin gate that getMatrix enforces.
   */
  static async computeMatrix(prisma, { yearNum, monthNum, employeeId }) {
    if (!yearNum || !monthNum || monthNum < 1 || monthNum > 12) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'A valid year and month are required.', 400);
    }

    const daysInMonth = new Date(yearNum, monthNum, 0).getDate();
    // The DB session runs at +05:30 and every stored value (punchTime, leave
    // dates, holiday dates) is the IST wall-clock. Prisma returns DATETIMEs
    // as Dates whose UTC fields equal that wall-clock, so SQL comparisons
    // must send the wall-clock as plain UTC — no offset conversion.
    const monthStart = new Date(Date.UTC(yearNum, monthNum - 1, 1));
    const monthEnd = new Date(Date.UTC(yearNum, monthNum, 1) - 1);

    // The self view (employeeId set) scopes every query to that one employee;
    // the HR view (employeeId null) scans all active employees.
    const empFilter = employeeId != null ? ' AND e.id = ?' : '';
    const logFilter = employeeId != null ? ' AND employeeId = ?' : '';
    const leafFilter = employeeId != null ? ' AND employeeId = ?' : '';

    // worksSaturday: for these employees Saturday is an ordinary working
    // day (no punch = LWP, no comp-off), so Saturdays are classified
    // per-employee instead of globally.
    const employees = await prisma.$queryRawUnsafe(
      `SELECT e.id, e.employeeCode, e.name, e.worksSaturday FROM employees e
       WHERE e.isActive = 1 ${empFilter} ORDER BY e.employeeCode ASC`,
      ...(employeeId != null ? [employeeId] : [])
    );

    await this.ensureManualPunchColumns(prisma);

    // All punch events in the month (scoped to one employee in the self view).
    const logs = await prisma.$queryRawUnsafe(
      `SELECT employeeId, punchTime, status, source, manualReason, manualNote, appliedLater, createdAt
       FROM attendance_logs
       WHERE punchTime >= ? AND punchTime <= ? AND status IN ('IN','OUT')${logFilter}
       ORDER BY punchTime ASC`,
      ...(employeeId != null ? [monthStart, monthEnd, employeeId] : [monthStart, monthEnd])
    );
    const hrDayLocks = await prisma.attendanceDayLock.findMany({
      where: { date: { gte: monthStart, lt: new Date(Date.UTC(yearNum, monthNum, 1)) } },
      select: { employeeId: true, date: true, isLocked: true, lockedBy: true, reason: true },
    });
    const lockedDays = new Map();
    const unlockedDays = new Map();
    for (const lock of hrDayLocks) {
      const key = `${lock.employeeId}:${new Date(lock.date).getUTCDate()}`;
      if (lock.isLocked) lockedDays.set(key, lock);
      else unlockedDays.set(key, lock);
    }

    // Approved leaves overlapping the month — a leave day overrides punch
    // data in the cell (matches the reference report where leave days show
    // as solid red "Leave" cells). startDate/endDate are stored as the IST
    // wall-clock dates the user chose, so compare against the IST dates of
    // the month window.
    // Leave dates are IST wall-clock dates stored in the DB; compare by
    // sending the wall-clock as plain UTC (the driver's round-trip is
    // UTC-fields == stored wall-clock, see monthStart above).
    const istMonthStart = new Date(Date.UTC(yearNum, monthNum - 1, 1, 0, 0, 0));
    const istMonthEnd = new Date(Date.UTC(yearNum, monthNum, 1, 0, 0, 0) - 1);
    const leafFilterAliased = employeeId != null ? ' AND l.employeeId = ?' : '';
    try {
      const { LeaveService } = require('./leave.service');
      await LeaveService.ensureLeavesTypeColumn(prisma);
    } catch { /* non-fatal if mock prisma */ }
    const leaves = await prisma.$queryRawUnsafe(
      `SELECT l.employeeId, l.type, l.startDate, l.endDate, l.status, l.isHalfDay, l.totalDays,
              lt.classification AS leaveClassification
       FROM leaves l
       LEFT JOIN leave_types lt ON BINARY lt.name = BINARY l.type
       WHERE l.status = 'APPROVED' AND l.endDate >= ? AND l.startDate <= ?${leafFilterAliased}
       ORDER BY l.startDate ASC`,
      ...(employeeId != null ? [istMonthStart, istMonthEnd, employeeId] : [istMonthStart, istMonthEnd])
    );

    const nextMonthStart = new Date(Date.UTC(yearNum, monthNum, 1));
    // WFH requests are keyed directly by employees.id and stored as IST
    // midnight (T00:00:00+05:30 = 18:30:00Z previous UTC day).
    const wfhRangeStart = new Date(monthStart.getTime() - 5.5 * 3600 * 1000);
    const wfhRangeEnd = new Date(nextMonthStart.getTime() - 5.5 * 3600 * 1000);
    const wfhRows = await prisma.$queryRawUnsafe(
      `SELECT employeeId, requestDate, isHalfDay FROM wfh_requests
       WHERE status = 'APPROVED' AND requestDate >= ? AND requestDate < ?${employeeId != null ? ' AND employeeId = ?' : ''}`,
      ...(employeeId != null ? [wfhRangeStart, wfhRangeEnd, employeeId] : [wfhRangeStart, wfhRangeEnd])
    ).catch(() => []);

    // Approved Comp-Off leave requests (multi-day or half-day) covering any day in this month.
    const monthFirstKey = `${yearNum}-${String(monthNum).padStart(2, '0')}-01`;
    const monthLastKey = `${yearNum}-${String(monthNum).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`;
    const compOffLeaveRows = await prisma.$queryRawUnsafe(
      `SELECT employeeId, startDate, endDate, isHalfDay
       FROM comp_off_leave_requests
       WHERE status = 'APPROVED' AND endDate >= ? AND startDate <= ?${employeeId != null ? ' AND employeeId = ?' : ''}`,
      ...(employeeId != null ? [monthFirstKey, monthLastKey, employeeId] : [monthFirstKey, monthLastKey])
    ).catch(() => []);

    // Holidays listed in the month (off-day detection for comp-off
    // eligibility). Ensure recurring holidays exist for this year first.
    try {
      const { HolidayService } = require('./holiday.service');
      await HolidayService.ensureRecurringForYear(prisma, yearNum);
    } catch { /* non-fatal on mock prisma */ }
    const holidays = await prisma.$queryRawUnsafe(
      `SELECT date FROM holidays WHERE date >= ? AND date < ?`,
      new Date(Date.UTC(yearNum, monthNum - 1, 1, 0, 0, 0)),
      new Date(Date.UTC(yearNum, monthNum, 1, 0, 0, 0))
    );
    const holidaySet = new Set(
      holidays.map((h) => {
        const istDate = new Date(h.date);
        return `${istDate.getUTCFullYear()}-${String(istDate.getUTCMonth() + 1).padStart(2, '0')}-${String(istDate.getUTCDate()).padStart(2, '0')}`;
      })
    );

    const monthFirstDayUtc = new Date(Date.UTC(yearNum, monthNum - 1, 1));
    const monthLastDayUtc = new Date(Date.UTC(yearNum, monthNum - 1, daysInMonth));

    // employeeId -> Map(dayNumber -> { type, unpaid }) on approved leave (clamped to month).
    const leaveDays = new Map();
    for (const row of leaves) {
      const empKey = String(row.employeeId);
      const rawStart = new Date(row.startDate);
      const rawEnd = new Date(row.endDate);
      const startDay = new Date(Date.UTC(rawStart.getUTCFullYear(), rawStart.getUTCMonth(), rawStart.getUTCDate()));
      const endDay = new Date(Date.UTC(rawEnd.getUTCFullYear(), rawEnd.getUTCMonth(), rawEnd.getUTCDate()));
      const clampedStart = startDay < monthFirstDayUtc ? monthFirstDayUtc : startDay;
      const clampedEnd = endDay > monthLastDayUtc ? monthLastDayUtc : endDay;
      if (clampedStart > clampedEnd) continue;
      if (!leaveDays.has(empKey)) leaveDays.set(empKey, new Map());
      const map = leaveDays.get(empKey);
      const leaveType = String(row.type || 'LEAVE').toUpperCase();
      const unpaid = String(row.leaveClassification || '').toUpperCase() === 'UNPAID' || /UNPAID|LWP|LOSS/i.test(leaveType);
      const isHalfDay = Boolean(Number(row.isHalfDay))
        || (row.totalDays != null && Number(row.totalDays) > 0 && Number(row.totalDays) < 1);
      for (let d = clampedStart.getUTCDate(); d <= clampedEnd.getUTCDate(); d++) {
        map.set(d, { type: leaveType, unpaid, isHalfDay });
      }
    }

    const wfhDays = new Map();
    for (const row of wfhRows) {
      const date = new Date(new Date(row.requestDate).getTime() + 5.5 * 3600 * 1000);
      if (date.getUTCFullYear() !== yearNum || date.getUTCMonth() + 1 !== monthNum) continue;
      const key = String(row.employeeId);
      if (!wfhDays.has(key)) wfhDays.set(key, new Map());
      wfhDays.get(key).set(date.getUTCDate(), { isHalfDay: Boolean(row.isHalfDay) });
    }

    const compOffDays = new Map();
    for (const row of compOffLeaveRows) {
      const rawStart = new Date(row.startDate);
      const rawEnd = new Date(row.endDate);
      const startDay = new Date(Date.UTC(rawStart.getUTCFullYear(), rawStart.getUTCMonth(), rawStart.getUTCDate()));
      const endDay = new Date(Date.UTC(rawEnd.getUTCFullYear(), rawEnd.getUTCMonth(), rawEnd.getUTCDate()));
      const clampedStart = startDay < monthFirstDayUtc ? monthFirstDayUtc : startDay;
      const clampedEnd = endDay > monthLastDayUtc ? monthLastDayUtc : endDay;
      if (clampedStart > clampedEnd) continue;
      const key = String(row.employeeId);
      if (!compOffDays.has(key)) compOffDays.set(key, new Map());
      const map = compOffDays.get(key);
      for (let d = clampedStart.getUTCDate(); d <= clampedEnd.getUTCDate(); d++) {
        map.set(d, { isHalfDay: Boolean(row.isHalfDay) });
      }
    }

    // employeeId -> day -> { firstIn, lastOut, hasManual }
    // If HR unlocked a day and a MANUAL punch was recorded, MANUAL overrides DAT.
    const byEmpDay = new Map();
    for (const log of logs) {
      const empId = String(log.employeeId);
      // `punchTime` arrives as a Date whose UTC fields equal the stored IST
      // wall-clock, so the IST day and HH:MM are read straight off the UTC
      // components — adding an offset here would double-shift the time.
      const istDate = log.punchTime;
      const dayNum = istDate.getUTCDate();
      // Only keep days that belong to the requested month (IST boundary).
      if (istDate.getUTCFullYear() !== yearNum || (istDate.getUTCMonth() + 1) !== monthNum) continue;
      if (!byEmpDay.has(empId)) byEmpDay.set(empId, new Map());
      const dayMap = byEmpDay.get(empId);
      let cell = dayMap.get(dayNum);
      const isManual = String(log.source || '').toUpperCase() === 'MANUAL';
      if (!cell) {
        cell = {
          firstIn: null,
          lastOut: null,
          hasManual: false,
          manualReason: null,
          manualNote: null,
          appliedLater: false,
          manualAppliedAt: null,
        };
        dayMap.set(dayNum, cell);
      }
      if (isManual && !cell.hasManual) {
        cell.firstIn = null;
        cell.lastOut = null;
        cell.hasManual = true;
      } else if (!isManual && cell.hasManual) {
        continue;
      }
      if (isManual) {
        if (log.manualReason) cell.manualReason = String(log.manualReason);
        if (log.manualNote) cell.manualNote = String(log.manualNote);
        if (Number(log.appliedLater)) cell.appliedLater = true;
        if (log.createdAt && (!cell.manualAppliedAt || new Date(log.createdAt) > new Date(cell.manualAppliedAt))) {
          cell.manualAppliedAt = log.createdAt;
        }
      }
      const hh = String(istDate.getUTCHours()).padStart(2, '0');
      const mm = String(istDate.getUTCMinutes()).padStart(2, '0');
      const timeStr = hh + ':' + mm;
      if (String(log.status).toUpperCase() === 'IN') {
        if (!cell.firstIn || timeStr < cell.firstIn) cell.firstIn = timeStr;
      } else if (cell.lastOut === null || timeStr > cell.lastOut) {
        cell.lastOut = timeStr;
      }
    }

    // Off-day flags per calendar day: weekends (Sat/Sun) and listed
    // holidays. A punch-in on an off day earns the employee a comp-off
    // credit (valid 3 months, per the comp-off policy).
    // The calendar day is the IST wall-clock day, which is what we compute
    // directly in UTC (no offset — that would shift the weekday).
    const globalOffDays = new Set();
    const sundayDays = new Set();
    for (let d = 1; d <= daysInMonth; d++) {
      const istDate = new Date(Date.UTC(yearNum, monthNum - 1, d));
      const weekday = istDate.getUTCDay(); // 0=Sun, 6=Sat
      const dateKey = `${yearNum}-${String(monthNum).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      if (weekday === 0 || weekday === 6 || holidaySet.has(dateKey)) globalOffDays.add(d);
      if (weekday === 0) sundayDays.add(d);
    }

    const dateKeyFor = (d) => `${yearNum}-${String(monthNum).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    // worksSaturday: for these employees Saturday is an ordinary working day —
    // a missing punch classifies as LWP like any other weekday, and a
    // Saturday punch earns no comp-off. Sundays and listed holidays (including
    // a holiday that falls on a Saturday) remain off days for everyone.
    const offDaysFor = (emp) => {
      if (!emp.worksSaturday) return globalOffDays;
      const set = new Set(sundayDays);
      for (let d = 1; d <= daysInMonth; d++) {
        if (holidaySet.has(dateKeyFor(d))) set.add(d);
      }
      return set;
    };

    const rows = employees.map((emp) => {
      const dayMap = byEmpDay.get(String(emp.id));
      const empLeaveDays = leaveDays.get(String(emp.id));
      const empWfhDays = wfhDays.get(String(emp.id));
      const empCompOffDays = compOffDays.get(String(emp.id));
      const days = [];
      for (let d = 1; d <= daysInMonth; d++) {
        const cell = dayMap?.get(d);
        const firstIn = cell?.firstIn || null;
        const lastOut = cell?.lastOut || null;
        const hasIn = !!firstIn;
        const hasOut = !!lastOut;
        const leaveInfo = empLeaveDays?.get(d) || null;
        const leaveType = leaveInfo?.type || null;
        const isUnpaidLeave = Boolean(leaveInfo?.unpaid);
        const onLeave = Boolean(leaveType);
        const wfhInfo = empWfhDays?.get(d) || null;
        const onWfh = Boolean(wfhInfo);
        const compOffInfo = empCompOffDays?.get(d) || null;
        const onCompOff = Boolean(compOffInfo);
        const isOffDay = offDaysFor(emp).has(d);
        const hrLock = lockedDays.get(`${emp.id}:${d}`);
        const hrUnlock = unlockedDays.get(`${emp.id}:${d}`);

        // Classification follows the standard 09:30–18:30 window:
        //  - a first punch-in after 09:30 -> FHDL (First Half Day Leave)
        //  - a last punch-out before 18:30 -> SHDL (Second Half Day Leave)
        //  - both sides on time -> P (full day)
        //  - only one side captured, or a mid-day start after the 13:45
        //    lunch break -> HDL (generic half day)
        const lateIn = hasIn && firstIn >= '09:31';
        const earlyOrMissingOut = !hasOut || lastOut <= '18:29';
        const tags = [];
        // No data at all on an off day is expected — not a gap.
        let status = '—';
        let halfDay = false;
        if (onLeave) {
          status = 'L';
        } else if (onWfh) {
          status = 'WFH';
        } else if (onCompOff) {
          status = 'CO';
        } else if (!isOffDay) {
          if (!hasIn) {
            status = 'LWP';
          } else if (lateIn && !earlyOrMissingOut) {
            status = 'FHDL';
            halfDay = true;
            tags.push('FHDL');
          } else if (!lateIn && earlyOrMissingOut) {
            status = 'SHDL';
            halfDay = true;
            tags.push('SHDL');
          } else {
            // Late IN combined with early/no OUT is unpaid.
            status = lateIn ? 'LWP' : 'P';
          }
        }
        // Punched in on a weekend/holiday -> comp-off eligible (3-month
        // validity matches comp_off_policy.expiryMonths).
        const compOffEligible = isOffDay && hasIn && !onLeave;

        const isManual = Boolean(cell?.hasManual);
        const manualReason = cell?.manualReason || null;
        const manualReasonLabel = manualReason ? (MANUAL_PUNCH_REASONS[manualReason] || manualReason) : null;
        const manualNote = cell?.manualNote || null;
        const appliedLater = Boolean(cell?.appliedLater || (isManual && hrUnlock));
        const manualAppliedAt = cell?.manualAppliedAt ? new Date(cell.manualAppliedAt).toISOString() : null;

        days.push({
          day: d,
          in: firstIn,
          out: lastOut,
          status,
          onLeave,
          leaveType,
          leaveHalfDay: Boolean(leaveInfo?.isHalfDay),
          isUnpaidLeave,
          onWfh,
          wfhHalfDay: Boolean(wfhInfo?.isHalfDay),
          onCompOff,
          compOffHalfDay: Boolean(compOffInfo?.isHalfDay),
          hrLocked: Boolean(hrLock),
          hrUnlocked: Boolean(hrUnlock),
          lockReason: hrLock?.reason || hrUnlock?.reason || null,
          isManual,
          manualReason,
          manualReasonLabel,
          manualNote,
          appliedLater,
          manualAppliedAt,
          halfDay,
          halfDayTags: tags,
          isOffDay,
          compOffEligible,
          hasPunch: hasIn || hasOut,
        });
      }
      return {
        employeeId: String(emp.id),
        employeeCode: emp.employeeCode,
        name: emp.name,
        days,
      };
    });

    return {
      yearNum,
      monthNum,
      daysInMonth,
      rows,
    };
  }

  /**
   * Self-only month matrix: the same data as getMatrix but filtered to the
   * requesting employee's own row, and enriched with per-day metadata the
   * employee calendar needs to decide what each day cell allows:
   *
   *   - isOffDay      weekend (Sat/Sun = weekly off) or a listed holiday
   *   - holidayName   the holiday, when the day is a listed holiday
   *   - locked        a device (.dat) punch already exists for the day — the
   *                    entry is read-only, no manual editing by anyone
   *   - canSelfPunch  when an approved WFH request covers the day, or the day
   *                    is a weekly off / holiday (earning comp-off credit), and
   *                    there is no device punch — the web app is not a punch
   *                    device, self-punches are the exception, not the rule
   *
   * @returns {Promise<object>} single-row matrix shaped like getMatrix + meta
   */
  static async getMyMatrix(reqUser, { year, month }) {
    const prisma = this.getPrisma();
    const profileId = await this.resolveTargetEmployee(reqUser, reqUser.id);
    const profile = await prisma.$queryRawUnsafe(
      'SELECT id, employeeCode, name, worksSaturday FROM employees WHERE id = ? LIMIT 1',
      profileId
    );
    if (!profile || !profile.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee profile not found.', 404);
    }
    const emp = profile[0];

    // Build only this employee's row, bypassing the HR/Super-Admin gate in
    // getMatrix — an employee is always allowed to view their own attendance.
    const { yearNum, monthNum, daysInMonth, rows } = await this.computeMatrix(prisma, {
      yearNum: Number(year),
      monthNum: Number(month),
      employeeId: profileId,
    });
    const row = (rows || [])[0] || null;
    const meta = await this.buildDayMeta(reqUser, {
      yearNum,
      monthNum,
      daysInMonth,
      profileId,
      worksSaturday: Boolean(emp.worksSaturday),
    });

    return {
      year: yearNum,
      month: monthNum,
      daysInMonth,
      employee: { id: String(emp.id), employeeCode: emp.employeeCode, name: emp.name },
      days: row ? row.days.map((day, i) => ({ ...day, ...meta[i] })) : [],
    };
  }

  static async setDayLock(reqUser, { employeeId, date, isLocked, reason }) {
    if (!this.canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'Only HR Admin or Super Admin can lock attendance days.', 403);
    }
    const dayStart = this.istDayRange(date, false);
    if (!dayStart) throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'A valid attendance date is required.', 400);
    const prisma = this.getPrisma();
    const employee = await prisma.employee.findUnique({ where: { id: Number(employeeId) }, select: { id: true } });
    if (!employee) throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found.', 404);
    const lock = await prisma.attendanceDayLock.upsert({
      where: { employeeId_date: { employeeId: employee.id, date: dayStart } },
      create: { employeeId: employee.id, date: dayStart, isLocked: Boolean(isLocked), lockedBy: Number(reqUser.id), reason: reason || null },
      update: { isLocked: Boolean(isLocked), lockedBy: Number(reqUser.id), reason: reason || null },
    });
    await prisma.auditLog.create({ data: {
      actorId: String(reqUser.id), actorRole: reqUser.role,
      action: lock.isLocked ? 'LOCK_ATTENDANCE_DAY' : 'UNLOCK_ATTENDANCE_DAY',
      entityType: 'AttendanceDayLock', entityId: String(lock.id),
      metadata: JSON.stringify({ employeeId: employee.id, date, reason: reason || null }),
    } });
    return { employeeId: String(employee.id), date, isLocked: lock.isLocked, reason: lock.reason };
  }

  /**
   * Employee applies a manual punch pair for a specific calendar day — the
   * day-click flow on the employee calendar. Guarded by the same rule the
   * matrix exposes: the day must be an APPROVED WFH day, a weekly off, or a
   * holiday, and must have no device-import punch already. Idempotent per day (re-applying
   * overwrites that day's manual events), and manual events are clearly
   * marked so HR can see and correct them.
   */
  static async applyPunch(reqUser, { date, punchIn, punchOut, reason, note }) {
    const prisma = this.getPrisma();
    await this.ensureManualPunchColumns(prisma);
    const { WFHAllocationService } = require('./wfh-allocation.service');
    const profileId = await this.resolveTargetEmployee(reqUser, reqUser.id);

    // ---- validate the day -----------------------------------------------
    const dayStart = this.istDayRange(date, false);
    const dayEnd = this.istDayRange(date, true);
    if (!dayStart || !dayEnd) {
      throw new AppError(AppErrorCodes.INVALID_INPUT, 'A valid date (YYYY-MM-DD) is required.', 400);
    }
    const hrLock = await prisma.attendanceDayLock.findUnique({
      where: { employeeId_date: { employeeId: Number(profileId), date: dayStart } },
      select: { isLocked: true },
    });
    if (hrLock?.isLocked) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'HR has locked this attendance day.', 403);
    }
    const hrUnlocked = hrLock !== null && hrLock !== undefined && hrLock.isLocked === false;

    // ---- time validation (shared) -----------------------------------------
    if (!punchIn || !/^\d{2}:\d{2}$/.test(punchIn)) {
      throw new AppError(AppErrorCodes.INVALID_INPUT, 'Punch-in time is required (HH:MM).', 400);
    }
    if (punchOut && !/^\d{2}:\d{2}$/.test(punchOut)) {
      throw new AppError(AppErrorCodes.INVALID_INPUT, 'Punch-out time must be HH:MM.', 400);
    }
    if (punchOut && punchOut < punchIn) {
      throw new AppError(AppErrorCodes.INVALID_INPUT, 'Punch-out must be after punch-in.', 400);
    }

    const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
    const todayKey = istNow.toISOString().slice(0, 10);
    const nowHhmm = istNow.toISOString().slice(11, 16);
    if (date > todayKey) {
      throw new AppError(AppErrorCodes.INVALID_INPUT, 'Cannot apply attendance punch for a future date.', 400);
    }
    if (date === todayKey) {
      if (punchIn > nowHhmm) {
        throw new AppError(
          AppErrorCodes.INVALID_INPUT,
          `Punch-in time cannot be in the future (current time is ${nowHhmm} IST).`,
          400
        );
      }
      if (punchOut && punchOut > nowHhmm) {
        throw new AppError(
          AppErrorCodes.INVALID_INPUT,
          `Punch-out time cannot be in the future (current time is ${nowHhmm} IST).`,
          400
        );
      }
    }

    // ---- WFH allocation path ---------------------------------------------
    // A standing allocation exempts the employee from device attendance: they
    // self-punch their day. Only TODAY is editable — previous and future
    // days stay locked — and a punch-in may not be in the future while a
    // punch-out may not be in the past.
    const wfhAllocated = await WFHAllocationService.isActiveFor(prisma, profileId);
    if (hrUnlocked) {
      // HR Admin explicitly unlocked this day — overrides device & WFH locks.
    } else if (wfhAllocated) {
      const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
      const todayKey = istNow.toISOString().slice(0, 10);
      if (date !== todayKey) {
        throw new AppError(
          AppErrorCodes.INVALID_INPUT,
          'You can enter a punch for today only — previous and future days are locked.',
          400
        );
      }
      // Punch-in cannot be back-dated and punch-out cannot be pre-dated — the
      // times are entered in real time as the day is lived. On a re-apply the
      // morning punch-in is already recorded, so its recorded time (not
      // "now") becomes the floor: the employee may keep/correct it, but not
      // backdate further. Punch-out stays floored at "now" — no pre-entering.
      const nowHhmm = `${String(istNow.getUTCHours()).padStart(2, '0')}:${String(istNow.getUTCMinutes()).padStart(2, '0')}`;
      if (punchIn > nowHhmm) {
        throw new AppError(AppErrorCodes.INVALID_INPUT, 'Punch-in time cannot be in the future.', 400);
      }
      if (punchOut && punchOut > nowHhmm) {
        throw new AppError(AppErrorCodes.INVALID_INPUT, 'Punch-out time cannot be in the future.', 400);
      }
      // Allocated employees are device-exempt: existing .dat punches do not
      // block the manual entry (that is the point of the allocation).
    } else {
      // ---- standard path ---------------------------------------------------
      // A punch is allowed on a WFH day, and also on a weekly off / holiday,
      // where it earns a comp-off credit instead of marking the day LWP.
      // wfh_requests covers a single day (requestDate) — the live table has no
      // endDate column, so only an exact date match counts as approved WFH.
      const wfh = await prisma.$queryRawUnsafe(
        "SELECT id FROM wfh_requests WHERE employeeId = ? AND status = 'APPROVED' AND DATE(DATE_ADD(requestDate, INTERVAL 330 MINUTE)) = ? LIMIT 1",
        profileId,
        date
      );

      const punchDate = new Date(`${date}T00:00:00Z`);
      const weekday = punchDate.getUTCDay();
      // worksSaturday: Saturday is an ordinary working day, so it is not a
      // self-punch-eligible off day for that employee (Sundays and holidays
      // still are).
      const worksSatRow = await prisma.$queryRawUnsafe(
        'SELECT worksSaturday FROM employees WHERE id = ? LIMIT 1',
        profileId
      );
      const worksSaturday = Boolean(worksSatRow && worksSatRow[0] && worksSatRow[0].worksSaturday);
      const isWeeklyOff = weekday === 0 || (weekday === 6 && !worksSaturday);
      const holidayRows = await prisma.$queryRawUnsafe(
        'SELECT id FROM holidays WHERE date = ? LIMIT 1',
        date
      );
      const isHoliday = (holidayRows || []).length > 0;
      const hasWfh = (wfh || []).length > 0;

      if (!hasWfh) {
        throw new AppError(
          AppErrorCodes.INVALID_INPUT,
          'Self-punch is only allowed on a day with an approved WFH request.',
          400
        );
      }

      const deviceRows = await prisma.$queryRawUnsafe(
        'SELECT COUNT(*) AS c FROM attendance_logs WHERE employeeId = ? AND source = ? AND punchTime >= ? AND punchTime <= ?',
        profileId,
        'DAT',
        dayStart,
        dayEnd
      );
      if (deviceRows && Number(deviceRows[0].c) > 0) {
        throw new AppError(
          AppErrorCodes.INVALID_INPUT,
          'This day already has device attendance, so it is locked and cannot be edited.',
          409
        );
      }
    }

    // ---- write the manual events (idempotent per day) --------------------
    const manualReason = reason ? String(reason).trim().slice(0, 100) : null;
    const manualNote = note ? String(note).trim().slice(0, 255) : null;
    const appliedLater = (hrUnlocked || date < todayKey) ? 1 : 0;

    const stamp = (hhmm) => `${date} ${hhmm}:00`;
    await prisma.$executeRawUnsafe(
      "DELETE FROM attendance_logs WHERE employeeId = ? AND source = ? AND punchTime >= ? AND punchTime <= ?",
      profileId,
      'MANUAL',
      dayStart,
      dayEnd
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO attendance_logs (employeeId, punchTime, status, source, importBatchId, manualReason, manualNote, appliedLater, createdAt)
       VALUES (?, ?, 'IN', 'MANUAL', NULL, ?, ?, ?, NOW(3))`,
      profileId,
      stamp(punchIn),
      manualReason,
      manualNote,
      appliedLater
    );
    if (punchOut) {
      await prisma.$executeRawUnsafe(
        `INSERT INTO attendance_logs (employeeId, punchTime, status, source, importBatchId, manualReason, manualNote, appliedLater, createdAt)
         VALUES (?, ?, 'OUT', 'MANUAL', NULL, ?, ?, ?, NOW(3))`,
        profileId,
        stamp(punchOut),
        manualReason,
        manualNote,
        appliedLater
      );
    }

    logger.info('Employee applied manual punch', {
      employeeId: profileId,
      date,
      punchIn,
      punchOut,
      manualReason,
      appliedLater: Boolean(appliedLater),
    });
    return {
      date,
      punchIn,
      punchOut: punchOut || null,
      reason: manualReason,
      note: manualNote,
      appliedLater: Boolean(appliedLater),
    };
  }

  /**
   * Per-day metadata for the employee calendar. Kept separate from getMatrix
   * so the HR multi-employee view stays cheap; returns an array aligned to
   * row.days (index 0 = day 1 of the month).
   */
  /**
   * 1-click live IST Punch In / Punch Out for today.
   * Allowed for standing WFH-allocated employees (and employees with an
   * approved WFH request for today). Always stamps live server IST time so
   * employees cannot backdate or pre-date punches.
   */
  static async selfPunchNow(reqUser, action) {
    const act = String(action || '').trim().toUpperCase();
    if (!['IN', 'OUT'].includes(act)) {
      throw new AppError(AppErrorCodes.INVALID_INPUT, "Action must be 'IN' or 'OUT'.", 400);
    }
    const prisma = this.getPrisma();
    const { WFHAllocationService } = require('./wfh-allocation.service');
    const profileId = await this.resolveTargetEmployee(reqUser, reqUser.id);

    const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
    const todayKey = istNow.toISOString().slice(0, 10);
    const nowHhmm = `${String(istNow.getUTCHours()).padStart(2, '0')}:${String(istNow.getUTCMinutes()).padStart(2, '0')}`;
    const dayStart = this.istDayRange(todayKey, false);
    const dayEnd = this.istDayRange(todayKey, true);

    const wfhAllocated = await WFHAllocationService.isActiveFor(prisma, profileId);
    if (!wfhAllocated) {
      const approvedToday = await prisma.$queryRawUnsafe(
        "SELECT id FROM wfh_requests WHERE employeeId = ? AND status = 'APPROVED' AND DATE(DATE_ADD(requestDate, INTERVAL 330 MINUTE)) = ? LIMIT 1",
        profileId,
        todayKey
      );
      if (!approvedToday || !approvedToday.length) {
        throw new AppError(
          AppErrorCodes.FORBIDDEN,
          'Live WFH Punch-In/Out is only available for WFH-allocated employees or on an approved WFH day.',
          403
        );
      }
    }

    const existing = await prisma.$queryRawUnsafe(
      `SELECT id, status, SUBSTRING(punchTime, 12, 5) AS hhmm
       FROM attendance_logs
       WHERE employeeId = ? AND source = 'MANUAL' AND punchTime >= ? AND punchTime <= ?
       ORDER BY punchTime ASC`,
      profileId,
      dayStart,
      dayEnd
    );
    const existingIn = (existing || []).find((r) => r.status === 'IN');

    if (act === 'IN') {
      if (existingIn) {
        throw new AppError(AppErrorCodes.CONFLICT, `You have already punched in today at ${existingIn.hhmm}.`, 409);
      }
      return this.applyPunch(reqUser, { date: todayKey, punchIn: nowHhmm });
    }

    // act === 'OUT'
    if (!existingIn) {
      throw new AppError(AppErrorCodes.INVALID_INPUT, 'Please punch in first before punching out.', 400);
    }
    return this.applyPunch(reqUser, { date: todayKey, punchIn: existingIn.hhmm, punchOut: nowHhmm });
  }

  static async buildDayMeta(reqUser, { yearNum, monthNum, daysInMonth, profileId, worksSaturday = false }) {
    const prisma = this.getPrisma();
    const { WFHAllocationService } = require('./wfh-allocation.service');

    // Standing WFH allocation: the employee is exempt from device attendance
    // and self-punches — but ONLY today's day is editable (previous/future
    // days stay locked). Device punches no longer lock the day (the whole
    // point of the exemption is that the device data is ignored).
    const wfhAllocated = await WFHAllocationService.isActiveFor(prisma, profileId);
    const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
    const todayKey = istNow.toISOString().slice(0, 10); // IST calendar day (YYYY-MM-DD)
    const todayDay = todayKey.slice(0, 7) === `${yearNum}-${String(monthNum).padStart(2, '0')}` ? Number(todayKey.slice(8, 10)) : null;

    const monthStart = new Date(Date.UTC(yearNum, monthNum - 1, 1));
    const monthEnd = new Date(Date.UTC(yearNum, monthNum, 1) - 1);

    // Approved WFH days in the month. Stored as IST midnight (18:30:00Z
    // previous day), so shift by +5.5h when extracting month/day.
    const wfhRangeStart = new Date(monthStart.getTime() - 5.5 * 3600 * 1000);
    const wfhRangeEnd = new Date(Date.UTC(yearNum, monthNum, 1) - 5.5 * 3600 * 1000);
    const wfhRows = await prisma.$queryRawUnsafe(
      `SELECT requestDate FROM wfh_requests
       WHERE employeeId = ? AND status = 'APPROVED' AND requestDate >= ? AND requestDate < ?`,
      profileId,
      wfhRangeStart,
      wfhRangeEnd
    );
    const wfhDays = new Set();
    for (const w of wfhRows || []) {
      const ist = new Date(new Date(w.requestDate).getTime() + 5.5 * 3600 * 1000);
      if (ist.getUTCFullYear() !== yearNum || ist.getUTCMonth() + 1 !== monthNum) continue;
      const dayNum = ist.getUTCDate();
      if (dayNum >= 1 && dayNum <= daysInMonth) wfhDays.add(dayNum);
    }

    // Holidays in the month (ensure recurring holidays exist for this year).
    try {
      const { HolidayService } = require('./holiday.service');
      await HolidayService.ensureRecurringForYear(prisma, yearNum);
    } catch { /* non-fatal on mock prisma */ }
    const holidays = await prisma.$queryRawUnsafe(
      'SELECT date, name FROM holidays WHERE date >= ? AND date < ?',
      monthStart,
      new Date(Date.UTC(yearNum, monthNum, 1))
    );
    const holidayByDay = new Map();
    for (const h of holidays || []) {
      const hd = new Date(h.date).getUTCDate();
      if (hd >= 1 && hd <= daysInMonth && !holidayByDay.has(hd)) holidayByDay.set(hd, h.name || 'Holiday');
    }

    // Device punches this month: which days carry .dat data (locked days).
    const deviceRows = await prisma.$queryRawUnsafe(
      'SELECT punchTime FROM attendance_logs WHERE employeeId = ? AND source = ? AND punchTime >= ? AND punchTime <= ?',
      profileId,
      'DAT',
      monthStart,
      monthEnd
    );
    const deviceDays = new Set();
    for (const d of deviceRows || []) {
      const dayNum = new Date(d.punchTime).getUTCDate();
      if (dayNum >= 1 && dayNum <= daysInMonth) deviceDays.add(dayNum);
    }

    const hrLocks = await prisma.attendanceDayLock.findMany({
      where: { employeeId: Number(profileId), date: { gte: monthStart, lte: monthEnd } },
      select: { date: true, isLocked: true },
    });
    const hrLockByDay = new Map();
    for (const l of hrLocks) {
      hrLockByDay.set(new Date(l.date).getUTCDate(), l);
    }

    const days = [];
    for (let d = 1; d <= daysInMonth; d++) {
      const offDate = new Date(Date.UTC(yearNum, monthNum - 1, d));
      const weekday = offDate.getUTCDay(); // 0=Sun, 6=Sat
      // worksSaturday: Saturday is an ordinary working day, so it only counts
      // as a weekly off for employees who do NOT work Saturdays. Sundays and
      // holidays still apply to everyone.
      const isWeeklyOff = weekday === 0 || (weekday === 6 && !worksSaturday);
      const holidayName = holidayByDay.get(d) || null;
      const isOffDay = isWeeklyOff || !!holidayName;
      const hasDevice = deviceDays.has(d);
      const wfh = wfhDays.has(d);
      const hrLock = hrLockByDay.get(d);
      const hrLocked = hrLock?.isLocked === true;
      const hrUnlocked = hrLock !== undefined && hrLock.isLocked === false;

      if (wfhAllocated) {
        days.push({
          isOffDay,
          isWeeklyOff,
          holidayName,
          locked: hrLocked ? true : hrUnlocked ? false : d !== todayDay,
          hrUnlocked,
          wfh: true,
          wfhAllocated: true,
          canSelfPunch: hrLocked ? false : hrUnlocked ? true : d === todayDay,
        });
      } else {
        days.push({
          isOffDay,
          isWeeklyOff,
          holidayName,
          locked: hrLocked ? true : hrUnlocked ? false : hasDevice,
          hrUnlocked,
          wfh,
          wfhAllocated: false,
          canSelfPunch: hrLocked ? false : hrUnlocked ? true : (wfh && !hasDevice),
        });
      }
    }
    return days;
  }

  static istDayRange(value, endOfDay = false) {
    const parts = String(value || '').split('-').map((part) => Number(part));
    if (parts.length !== 3 || parts.some((part) => Number.isNaN(part))) {
      return null;
    }
    const [year, month, day] = parts;
    // Stored punch times are IST wall-clock and the driver round-trips them
    // with UTC-fields == wall-clock, so send the wall-clock boundaries as
    // plain UTC — no offset (matching how getMatrix's monthStart is built).
    const utcStart = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
    const utcEnd = new Date(Date.UTC(year, month - 1, day + 1, 0, 0, 0) - 1);
    return endOfDay ? utcEnd : utcStart;
  }

  static async resolveTargetEmployee(reqUser, targetEmployeeId) {
    if (!targetEmployeeId) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Employee ID is required.', 400);
    }

    const prismaClient = this.getPrisma();

    let rows = [];

    if (String(targetEmployeeId) === String(reqUser.id)) {
      rows = await prismaClient.$queryRawUnsafe(
        'SELECT id, userId, isActive FROM employees WHERE userId = ? LIMIT 1',
        Number(reqUser.id)
      );
    } else {
      rows = await prismaClient.$queryRawUnsafe(
        'SELECT id, userId, isActive FROM employees WHERE id = ? LIMIT 1',
        targetEmployeeId
      );

      if (!rows?.length) {
        throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found.', 404);
      }

      if (
        !this.canAccessAll(reqUser) &&
        String(rows[0].userId) !== String(reqUser.id)
      ) {
        throw new AppError(AppErrorCodes.FORBIDDEN, 'You can only access your own attendance records.', 403);
      }
    }

    if (!rows || !rows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee profile not found.', 404);
    }

    if (!rows[0].isActive) {
      throw new AppError(AppErrorCodes.INVALID_INPUT, 'Cannot access attendance for an inactive employee.', 400);
    }

    return String(rows[0].id);
  }

  static async getLastPunch(employeeId) {
    const prismaClient = this.getPrisma();
    const rows = await prismaClient.$queryRawUnsafe(
      "SELECT id, punchTime, status FROM attendance_logs WHERE employeeId = ? ORDER BY punchTime DESC, id DESC LIMIT 1",
      employeeId
    );
    return rows && rows.length ? rows[0] : null;
  }

  static async getEmployeeIsActive(employeeId) {
    const prismaClient = this.getPrisma();
    const rows = await prismaClient.$queryRawUnsafe(
      'SELECT isActive FROM employees WHERE id = ? LIMIT 1',
      employeeId
    );
    return rows && rows.length && Number(rows[0].isActive) === 1;
  }

  static async punchIn(reqUser, { employeeId, workMode }) {
    const mode = (workMode || 'OFFICE').toUpperCase();
    if (!['OFFICE', 'WFH'].includes(mode)) {
      throw new AppError(AppErrorCodes.INVALID_INPUT, 'Invalid work mode. Use OFFICE or WFH.', 400);
    }

    const targetEmployeeId = await this.resolveTargetEmployee(reqUser, employeeId);
    const prismaClient = this.getPrisma();

    if (!(await this.getEmployeeIsActive(targetEmployeeId))) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found.', 404);
    }

    const lastPunch = await this.getLastPunch(targetEmployeeId);
    if (lastPunch && String(lastPunch.status).toUpperCase() === 'IN') {
      throw new AppError(AppErrorCodes.ATTENDANCE_ALREADY_PUNCHED, 'You already have an active session. Please punch out first.', 409);
    }

    await prismaClient.$executeRawUnsafe(
      "INSERT INTO attendance_logs (employeeId, punchTime, status, source, importBatchId, createdAt) VALUES (?, NOW(), 'IN', 'MANUAL', NULL, NOW(3))",
      targetEmployeeId
    );

    const inserted = await prismaClient.$queryRawUnsafe(
      "SELECT id, punchTime FROM attendance_logs WHERE employeeId = ? AND status = 'IN' ORDER BY punchTime DESC, id DESC LIMIT 1",
      targetEmployeeId
    );

    const session = inserted && inserted[0];
    if (!session) {
      throw new AppError(AppErrorCodes.INTERNAL_ERROR, 'Punch in failed.', 500);
    }

    logger.info('Punch in recorded', { employeeId: targetEmployeeId, sessionId: session.id });
    return {
      id: String(session.id),
      attendanceId: String(session.id),
      punchIn: session.punchTime,
      punchOut: null,
      durationMinutes: 0,
      workMode: mode,
      date: this.formatIstDate(session.punchTime),
    };
  }

  static async punchOut(reqUser, { employeeId }) {
    const targetEmployeeId = await this.resolveTargetEmployee(reqUser, employeeId);
    const prismaClient = this.getPrisma();

    const lastPunch = await this.getLastPunch(targetEmployeeId);
    if (!lastPunch || String(lastPunch.status).toUpperCase() !== 'IN') {
      throw new AppError(AppErrorCodes.INVALID_INPUT, 'No active session to punch out from.', 400);
    }

    // Event time comes only from MySQL, rather than mixing SQL NOW() with a
    // Node clock. This keeps elapsed-time checks consistent with inserts.
    const elapsedRows = await prismaClient.$queryRawUnsafe(
      'SELECT TIMESTAMPDIFF(SECOND, ?, NOW()) AS elapsedSeconds',
      lastPunch.punchTime
    );
    const elapsedSeconds = Number(elapsedRows && elapsedRows.length ? elapsedRows[0].elapsedSeconds : NaN);
    if (!Number.isFinite(elapsedSeconds) || elapsedSeconds <= 0) {
      throw new AppError(AppErrorCodes.INVALID_INPUT, 'Punch-out time must be after punch-in time.', 400);
    }

    await prismaClient.$executeRawUnsafe(
      "INSERT INTO attendance_logs (employeeId, punchTime, status, source, importBatchId, createdAt) VALUES (?, NOW(), 'OUT', 'MANUAL', NULL, NOW(3))",
      targetEmployeeId
    );

    const inserted = await prismaClient.$queryRawUnsafe(
      "SELECT id, punchTime FROM attendance_logs WHERE employeeId = ? AND status = 'OUT' ORDER BY punchTime DESC, id DESC LIMIT 1",
      targetEmployeeId
    );

    const durationMinutes = Math.round(elapsedSeconds / 60);
    const session = inserted && inserted[0];

    if (!session) {
      throw new AppError(AppErrorCodes.INTERNAL_ERROR, 'Punch-out record was not created.', 500);
    }

    logger.info('Punch out recorded', { employeeId: targetEmployeeId, sessionId: session.id });
    return {
      id: String(session.id),
      punchOut: session.punchTime,
      durationMinutes,
    };
  }

  static async getOpenSession(reqUser) {
    const prismaClient = this.getPrisma();
    let employeeId = null;

    try {
      employeeId = await this.resolveTargetEmployee(reqUser, reqUser.id);
    } catch (err) {
      return null;
    }

    const lastPunch = await this.getLastPunch(employeeId);
    if (!lastPunch || String(lastPunch.status).toUpperCase() !== 'IN') {
      return null;
    }

    return {
      id: String(lastPunch.id),
      punchIn: lastPunch.punchTime,
      workMode: 'OFFICE',
    };
  }

  static buildHistoryFromLogs(rows) {
    const grouped = new Map();
    for (const row of rows) {
      const dateKey = this.formatIstDate(row.punchTime);
      if (!grouped.has(dateKey)) {
        grouped.set(dateKey, []);
      }
      grouped.get(dateKey).push(row);
    }

    const records = Array.from(grouped.entries()).map(([date, events]) => {
      const sessions = [];
      let currentIn = null;
      let totalMinutes = 0;

      for (const event of events) {
        if (String(event.status).toUpperCase() === 'IN') {
          if (currentIn) {
            sessions.push({ id: String(currentIn.id), punchIn: currentIn.punchTime, punchOut: null, durationMinutes: 0 });
          }
          currentIn = event;
        } else if (String(event.status).toUpperCase() === 'OUT' && currentIn) {
          const minutes = Math.max(0, Math.round((new Date(event.punchTime).getTime() - new Date(currentIn.punchTime).getTime()) / 60000));
          sessions.push({ id: String(currentIn.id), punchIn: currentIn.punchTime, punchOut: event.punchTime, durationMinutes: minutes });
          totalMinutes += minutes;
          currentIn = null;
        }
      }

      if (currentIn) {
        sessions.push({ id: String(currentIn.id), punchIn: currentIn.punchTime, punchOut: null, durationMinutes: 0 });
      }

      return {
        id: date,
        date: new Date(`${date}T00:00:00+05:30`).toISOString(),
        workMode: 'OFFICE',
        status: totalMinutes > 0 && totalMinutes < 240 ? 'PARTIAL' : (sessions.length ? 'PRESENT' : 'PRESENT'),
        totalMinutes,
        sessions,
        corrected: false,
      };
    });

    records.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    return records;
  }

  static async getHistory(reqUser, targetEmployeeId, { page = 1, startDate, endDate }) {
    const employeeId = await this.resolveTargetEmployee(reqUser, targetEmployeeId);
    const prismaClient = this.getPrisma();

    const conditions = ['employeeId = ?'];
    const params = [employeeId];
    if (startDate) {
      const start = this.istDayRange(startDate);
      if (!start) throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Invalid start date.', 400);
      conditions.push('punchTime >= ?');
      params.push(start);
    }
    if (endDate) {
      const end = this.istDayRange(endDate, true);
      if (!end) throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Invalid end date.', 400);
      conditions.push('punchTime <= ?');
      params.push(end);
    }

    const rows = await prismaClient.$queryRawUnsafe(
      'SELECT id, punchTime, status FROM attendance_logs WHERE ' + conditions.join(' AND ') + ' ORDER BY punchTime ASC, id ASC',
      ...params
    );

    const records = this.buildHistoryFromLogs(rows || []);
    const safePage = Number.isInteger(Number(page)) && Number(page) > 0 ? Number(page) : 1;
    const total = records.length;
    const startOffset = (safePage - 1) * PAGE_SIZE;
    const paged = records.slice(startOffset, startOffset + PAGE_SIZE);
    const pages = Math.ceil(total / PAGE_SIZE) || 1;

    return {
      records: paged,
      pagination: { page: safePage, pageSize: PAGE_SIZE, total, pages },
    };
  }

  static async getSummary(reqUser, targetEmployeeId, { startDate, endDate }) {
    const employeeId = await this.resolveTargetEmployee(reqUser, targetEmployeeId);
    const prismaClient = this.getPrisma();

    const conditions = ['employeeId = ?'];
    const params = [employeeId];
    if (startDate) {
      const start = this.istDayRange(startDate);
      if (!start) throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Invalid start date.', 400);
      conditions.push('punchTime >= ?');
      params.push(start);
    }
    if (endDate) {
      const end = this.istDayRange(endDate, true);
      if (!end) throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Invalid end date.', 400);
      conditions.push('punchTime <= ?');
      params.push(end);
    }

    const rows = await prismaClient.$queryRawUnsafe(
      'SELECT id, punchTime, status FROM attendance_logs WHERE ' + conditions.join(' AND ') + ' ORDER BY punchTime ASC, id ASC',
      ...params
    );

    const records = this.buildHistoryFromLogs(rows || []);
    const totalMinutes = records.reduce((sum, record) => sum + (record.totalMinutes || 0), 0);
    const totalDays = records.length;
    const totalSessions = records.reduce((sum, record) => sum + record.sessions.length, 0);
    return {
      totalDays,
      totalPresent: records.filter((record) => record.status === 'PRESENT').length,
      totalPartial: records.filter((record) => record.status === 'PARTIAL').length,
      totalMinutes,
      totalSessions,
      avgMinutesPerDay: totalDays > 0 ? Math.round(totalMinutes / totalDays) : 0,
    };
  }
}

module.exports = { AttendanceService };
