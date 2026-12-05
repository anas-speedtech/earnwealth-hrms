const { PrismaClient } = require('@prisma/client');
const { AppError, AppErrorCodes } = require('../errors/AppError');
const { Role } = require('../types/index');
const { moduleLogger } = require('../utils/logger');
const logger = moduleLogger('services.employee.service');
const { hashPassword } = require('../utils/password');
// Lazy require: leave.service reaches back into other services, so pulling it
// in at module load could create a circular-require during startup.
const { LeaveService } = require('./leave.service');

let prisma;

function getPrisma() {
  if (!prisma) {
    const { PrismaClient } = require('@prisma/client');
    prisma = new PrismaClient();
  }
  return prisma;
}

/**
 * Mirror a row from the legacy `employees` table into Prisma's
 * `employee_profiles` so that downstream services (payroll, payslip, salary
 * structures) that use Prisma relations can find the employee. If the profile
 * already exists it is updated; otherwise it is created.
 */
async function syncToEmployeeProfile(prismaClient, employeeRow) {
  // employee_profiles.userId is NOT NULL and is the upsert key: only mirror
  // employees that have a linked login account. Provisioning a login later
  // re-syncs the profile.
  if (!employeeRow || !employeeRow.id || !employeeRow.userId) return;
  // Upsert keyed on userId (the unique link to the account). Including userId
  // is mandatory: the column is NOT NULL, so an insert that omits it fails
  // with "Field 'userId' doesn't have a default value".
  await prismaClient.$executeRawUnsafe(`
    INSERT INTO employee_profiles
      (employeeCode, userId, firstName, lastName, departmentId, reportingManagerId, status, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, NOW(3), NOW(3))
    ON DUPLICATE KEY UPDATE
      employeeCode = VALUES(employeeCode),
      firstName = VALUES(firstName),
      lastName = VALUES(lastName),
      departmentId = VALUES(departmentId),
      reportingManagerId = VALUES(reportingManagerId),
      status = VALUES(status),
      updatedAt = NOW(3)
  `,
    employeeRow.employeeCode,
    employeeRow.userId ? Number(employeeRow.userId) : null,
    String(employeeRow.name || '').trim().split(/\s+/)[0] || '',
    String(employeeRow.name || '').trim().split(/\s+/).slice(1).join(' '),
    employeeRow.departmentId ? Number(employeeRow.departmentId) : null,
    employeeRow.reportingManagerId ? Number(employeeRow.reportingManagerId) : null,
    employeeRow.isActive ? 'ACTIVE' : 'INACTIVE'
  );
}

const PAGE_SIZE = 20;

/**
 * Trim a free-form name and collapse word blocks that got appended to
 * themselves on repeated edits. The `employees` table stores a single
 * `name` string; a past read bug once returned the whole string as the first
 * name, so a save re-appended the tail ("Muhammad Anas Yoonus" became
 * "...Anas Yoonus Anas Yoonus ..."). Collapsing a trailing word block that
 * equals the one immediately before it recovers the intended name and is a
 * no-op on any correct value.
 */
function normalizeName(raw) {
  const words = String(raw || '').trim().split(/\s+/).filter(Boolean);
  const out = words.slice();
  for (;;) {
    let removed = false;
    for (let block = 1; block * 2 <= out.length; block++) {
      const tail = out.slice(out.length - block).join('|');
      const prev = out.slice(out.length - 2 * block, out.length - block).join('|');
      if (tail === prev) {
        out.splice(out.length - block, block);
        removed = true;
        break;
      }
    }
    if (!removed) break;
  }
  return out.join(' ');
}

class EmployeeService {
  static canAccessAll(reqUser) {
    return [Role.SUPER_ADMIN, Role.HR_ADMIN].includes(reqUser.role);
  }

  /**
   * Column whitelist for list sorting. Keys map to SQL expressions on the
   * list query; anything else falls back to the default (newest first).
   */
  static SORT_COLUMNS = {
    employeeCode: ['e.employeeCode', 'e.id'],
    name: ['CONCAT(e.name, e.employeeCode)', 'e.id'],
    department: ['d.name', 'e.id'],
    designation: ['e.designation', 'e.id'],
    joiningDate: ['e.joiningDate', 'e.id'],
    // Status sorts on isActive; the client picks a sensible default
    // direction per column (see toggleSort) so "Active first" is the
    // natural starting order.
    status: ['e.isActive', 'e.id'],
  };

  static async list(reqUser, { page = 1, search = '', departmentId = '', designationId = '', status = '', sortBy = '', sortDir = 'asc' }) {
    if (!this.canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view employees.', 403);
    }

    const prismaClient = getPrisma();

    const safePage = Number.isInteger(Number(page)) && Number(page) > 0 ? Number(page) : 1;
    const limit = PAGE_SIZE;
    const offset = (safePage - 1) * PAGE_SIZE;

    // Sorting: only whitelisted columns reach SQL, so the value can never be
    // injected. Ties break on id for a stable order.
    const sortDirSql = String(sortDir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
    const [sortColumn, tieBreaker] = EmployeeService.SORT_COLUMNS[String(sortBy)] || ['e.id', 'e.id'];
    const orderBy = sortColumn === 'e.id'
      ? 'e.id DESC'
      : `${sortColumn} ${sortDirSql}, ${tieBreaker} ASC`;

    const whereParts = ['1 = 1'];
    const countParams = [];
    const params = [];

    if (search) {
      whereParts.push('(e.employeeCode LIKE ? OR e.name LIKE ? OR e.designation LIKE ?)');
      const searchParam = `%${search}%`;
      countParams.push(searchParam, searchParam, searchParam);
      params.push(searchParam, searchParam, searchParam);
    }

    if (departmentId) {
      whereParts.push('e.departmentId = ?');
      countParams.push(departmentId);
      params.push(departmentId);
    }

    if (status === 'ACTIVE') {
      whereParts.push('e.isActive = 1');
    } else if (status === 'INACTIVE') {
      whereParts.push('e.isActive = 0');
    }

    const whereClause = whereParts.join(' AND ');
    const countRows = await prismaClient.$queryRawUnsafe(
      `SELECT COUNT(*) AS count
       FROM employees e
       LEFT JOIN departments d ON d.id = e.departmentId
       LEFT JOIN users u ON u.id = e.userId
       WHERE ${whereClause}`,
      ...countParams
    );
    const total = countRows && countRows[0] ? Number(countRows[0].count) : 0;

    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT e.id, e.userId, e.employeeCode, e.name, e.designation, e.grade, e.joiningDate,
              e.departmentText, e.isActive, d.id AS departmentId, d.name AS departmentName, u.email,
              e.reportingManagerId, m.name AS reportingManagerName
       FROM employees e
       LEFT JOIN departments d ON d.id = e.departmentId
       LEFT JOIN users u ON u.id = e.userId
       LEFT JOIN employees m ON m.id = e.reportingManagerId
       WHERE ${whereClause}
       ORDER BY ${orderBy}
       LIMIT ? OFFSET ?`,
      ...params,
      limit,
      offset
    );

    const employees = (rows || []).map((e) => {
      const nameParts = String(e.name || '').trim().split(/\s+/);
      const firstName = nameParts.length ? nameParts[0] : '';
      const lastName = nameParts.slice(1).join(' ');
      return {
        id: String(e.id),
        userId: e.userId == null ? null : String(e.userId),
        employeeCode: e.employeeCode || '',
        firstName,
        lastName,
        email: e.email || '',
        grade: e.grade || '',
        phoneNumber: null,
        department: e.departmentId == null ? null : { id: String(e.departmentId), name: e.departmentName || e.departmentText || '' },
        designation: e.designation ? { id: '', name: e.designation } : null,
        manager: e.reportingManagerName ? { id: String(e.reportingManagerId), name: e.reportingManagerName } : null,
      employmentType: null,
        joiningDate: e.joiningDate,
        status: e.isActive ? 'ACTIVE' : 'INACTIVE',
        accountStatus: e.isActive ? 'ACTIVE' : 'INACTIVE',
      };
    });

    const pages = Math.ceil(total / PAGE_SIZE) || 1;

    return {
      employees,
      data: employees,
      pagination: { page: safePage, pageSize: PAGE_SIZE, total, pages },
    };
  }



  static async getById(reqUser, employeeProfileId) {
    const prismaClient = getPrisma();
    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT e.id, e.userId, e.employeeCode, e.name, e.designation, e.grade, e.joiningDate,
              e.departmentText, e.basicSalary, e.allowances, e.deductions, e.isActive,
              e.worksSaturday,
              e.reportingManagerId, m.name AS reportingManagerName,
              d.id AS departmentId, d.name AS departmentName, u.email
       FROM employees e
       LEFT JOIN departments d ON d.id = e.departmentId
       LEFT JOIN users u ON u.id = e.userId
       LEFT JOIN employees m ON m.id = e.reportingManagerId
       WHERE e.id = ?
       LIMIT 1`,
      employeeProfileId
    );

    if (!rows || !rows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found.', 404);
    }

    const profile = rows[0];
    const isSelf = reqUser.id === String(profile.userId);
    if (!isSelf && !this.canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view this profile.', 403);
    }

    const nameParts = String(profile.name || '').trim().split(/\s+/);
    const firstName = nameParts.length ? nameParts[0] : '';
    const lastName = nameParts.slice(1).join(' ');

    return {
      id: String(profile.id),
      userId: profile.userId == null ? null : String(profile.userId),
      employeeCode: profile.employeeCode || '',
      firstName,
      lastName,
      grade: profile.grade || '',
      // Saturday-working flag: drives attendance LWP/comp-off classification.
      worksSaturday: Boolean(profile.worksSaturday),
      dateOfBirth: null,
      gender: null,
      phoneNumber: null,
      personalEmail: null,
      address: null,
      department: profile.departmentId == null ? null : { id: String(profile.departmentId), name: profile.departmentName || profile.departmentText || '' },
      designation: profile.designation ? { id: '', name: profile.designation } : null,
      manager: profile.reportingManagerName ? { id: String(profile.reportingManagerId), name: profile.reportingManagerName } : null,
      employmentType: null,
      joiningDate: profile.joiningDate,
      basicSalary: profile.basicSalary,
      allowances: profile.allowances,
      deductions: profile.deductions,
      status: profile.isActive ? 'ACTIVE' : 'INACTIVE',
      email: profile.email || '',
      accountStatus: profile.isActive ? 'ACTIVE' : 'INACTIVE',
    };
  }

  static async create(reqUser, data) {
    if (!this.canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to create employees.', 403);
    }

    const prismaClient = getPrisma();

    const firstName = (data.firstName || '').trim();
    const lastName = (data.lastName || '').trim();
    const name = normalizeName(firstName + ' ' + lastName);
    const employeeCode = (data.employeeCode || '').trim();

    if (!employeeCode) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Employee code is required.', 400);
    }
    if (!name) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Employee name is required.', 400);
    }
    if (!data.joiningDate) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Joining date is required.', 400);
    }
    // A reporting manager is OPTIONAL at creation: the very first employee
    // (a founder / CEO) has nobody above them, so the top of the tree is
    // created without a manager. Everyone else SHOULD map to a higher person
    // (approvals and notifications fall back to HR Admins when a manager is
    // absent). Once set on an existing record the manager may not be cleared
    // through the update flow, which keeps the chain resolvable for the
    // people who do have a boss.
    const dateValue = new Date(data.joiningDate);
    if (Number.isNaN(dateValue.getTime())) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Invalid joining date.', 400);
    }

    const requiredNumericFields = ['basicSalary', 'allowances', 'deductions'];
    const numericValues = {};
    for (const field of requiredNumericFields) {
      if (data[field] === undefined || data[field] === null || data[field] === '') {
        throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Missing required employee field: ' + field + '.', 400);
      }
      const value = Number(data[field]);
      if (!Number.isFinite(value)) {
        throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Invalid employee field: ' + field + '.', 400);
      }
      numericValues[field] = value;
    }

    // deviceEnrollNo is the legacy biometric-device slot. It is optional: the
    // employee code is the identifier everywhere else, so accounts are
    // created without one. When supplied it must be a positive whole number.
    let deviceEnrollNo = null;
    if (data.deviceEnrollNo !== undefined && data.deviceEnrollNo !== null && data.deviceEnrollNo !== '') {
      deviceEnrollNo = Number(data.deviceEnrollNo);
      if (!Number.isInteger(deviceEnrollNo) || deviceEnrollNo <= 0) {
        throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Invalid device enrollment number.', 400);
      }
    }

    const existingCode = await prismaClient.$queryRawUnsafe(
      'SELECT id FROM employees WHERE employeeCode = ? LIMIT 1',
      employeeCode
    );

    // Reporting manager is mandatory. Validate it exists and is not the new
    // employee's own id (a brand-new employee has no row yet, so a self
    // reference is only a risk if the client reuses an existing id).
    let reportingManagerId = null;
    if (data.reportingManagerId) {
      const managerRows = await prismaClient.$queryRawUnsafe(
        'SELECT id, isActive FROM employees WHERE id = ? LIMIT 1',
        Number(data.reportingManagerId)
      );
      if (!managerRows || !managerRows.length) {
        throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Invalid reporting manager selected.', 400);
      }
      reportingManagerId = Number(data.reportingManagerId);
    }
    if (existingCode && existingCode.length) {
      throw new AppError(AppErrorCodes.DUPLICATE_ENTRY, 'An employee with this code already exists.', 409);
    }

    let departmentId = null;
    let departmentText = data.departmentText || null;

    if (data.departmentId) {
      const deptRows = await prismaClient.$queryRawUnsafe(
        'SELECT id, name FROM departments WHERE id = ? AND isActive = 1',
        data.departmentId
      );
      if (!deptRows || !deptRows.length) {
        throw new AppError(AppErrorCodes.INVALID_INPUT, 'Invalid department selected.', 400);
      }
      departmentId = Number(deptRows[0].id);
      departmentText = deptRows[0].name;
    }

    const designation = (data.designation || data.designationId || '').trim();
    const status = data.status || 'ACTIVE';
    const isActive = status === 'ACTIVE' ? 1 : 0;

    // Optional login account: when email + password are supplied, create the
    // linked user row BEFORE the employee insert so the FK can be set in one
    // statement. Without a password the employee record is created without
    // login access (provisioned via the invite flow later).
    const requestedRole = String(data.role || Role.EMPLOYEE).toUpperCase();
    if (![Role.EMPLOYEE, Role.HR_ADMIN, Role.SUPER_ADMIN].includes(requestedRole)) {
      throw new AppError(AppErrorCodes.INVALID_INPUT, 'Invalid role selected.', 400);
    }
    if (requestedRole === Role.SUPER_ADMIN && reqUser.role !== Role.SUPER_ADMIN) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'Only Super Admin can create a Super Admin account.', 403);
    }

    let linkedUserId = data.userId ? Number(data.userId) : null;
    const email = (data.email || '').trim().toLowerCase();
    if (data.password && email) {
      const dupUser = await prismaClient.$queryRawUnsafe(
        'SELECT id FROM users WHERE email = ? LIMIT 1',
        email
      );
      if (dupUser && dupUser.length) {
        throw new AppError(AppErrorCodes.DUPLICATE_ENTRY, 'An account with this email already exists.', 409);
      }
      const passwordHash = await hashPassword(data.password);
      const userInserted = await prismaClient.$executeRawUnsafe(
        'INSERT INTO users (name, email, passwordHash, role, isActive, createdAt, updatedAt) VALUES (?, ?, ?, ?, 1, NOW(3), NOW(3))',
        name,
        email,
        passwordHash,
        requestedRole
      );
      const userRows = await prismaClient.$queryRawUnsafe(
        'SELECT id FROM users WHERE email = ? LIMIT 1',
        email
      );
      linkedUserId = userRows && userRows.length ? Number(userRows[0].id) : null;
      if (!linkedUserId) {
        throw new AppError(AppErrorCodes.INTERNAL_ERROR, 'Login account creation failed.', 500);
      }
      void userInserted;
    }

    const grade = (data.grade !== undefined && data.grade !== null)
      ? String(data.grade).trim() || null
      : null;

    await prismaClient.$executeRawUnsafe(
      'INSERT INTO employees (employeeCode, name, designation, grade, joiningDate, deviceEnrollNo, basicSalary, allowances, deductions, isActive, departmentId, departmentText, userId, reportingManagerId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3), NOW(3))',
      employeeCode,
      name,
      designation,
      grade,
      dateValue.toISOString().slice(0, 10),
      deviceEnrollNo,
      numericValues.basicSalary,
      numericValues.allowances,
      numericValues.deductions,
      isActive,
      departmentId,
      departmentText,
      linkedUserId,
      reportingManagerId
    );

    // The INSERT above does not expose the auto-generated id, so resolve it
    // by the unique employeeCode before the record is read back.
    const insertedRows = await prismaClient.$queryRawUnsafe(
      'SELECT id, employeeCode, name, userId, departmentId, reportingManagerId, isActive FROM employees WHERE employeeCode = ? LIMIT 1',
      employeeCode
    );
    const inserted = insertedRows && insertedRows[0];

    // Mirror into Prisma's employee_profiles so payslip / payroll can find us.
    // No-op for employees without a linked login account (see the guard in
    // syncToEmployeeProfile: the upsert key userId is NOT NULL).
    if (inserted) {
      void syncToEmployeeProfile(prismaClient, inserted);
    }

    try {
      await prismaClient.auditLog.create({
        data: {
          actorId: String(reqUser.id),
          actorRole: reqUser.role,
          action: 'CREATE_EMPLOYEE',
          entityType: 'Employee',
          entityId: String(inserted.id),
        },
      });
    } catch (err) {
      logger.warn('Audit log write failed', { action: 'CREATE_EMPLOYEE', error: err.message });
    }

    // Configure the leave types this employee is entitled to (opt-in list
    // from the create form). A balance row marks a type as "configured" for
    // the employee; seeding it here means the dashboard / apply-leave
    // screens show only their types immediately. Shared helper with the
    // /admin-users provisioning path.
    let leaveTypesCreated = 0;
    if (Array.isArray(data.leaveTypes) && data.leaveTypes.length) {
      leaveTypesCreated = await LeaveService.seedLeaveTypesForEmployee(inserted.id, data.leaveTypes);
    }

    // Mirror into Prisma's employee_profiles so payslip / payroll can find us.
    void syncToEmployeeProfile(prismaClient, {
      id: inserted.id, employeeCode, name, userId: linkedUserId,
      departmentId, reportingManagerId, isActive,
    });

    logger.info('Employee created', { employeeId: inserted.id, actorId: reqUser.id, leaveTypesCreated });

    return {
      id: String(inserted.id),
      employeeCode,
      firstName,
      lastName,
      designation,
      grade: grade || '',
      joiningDate: dateValue.toISOString().slice(0, 10),
      departmentId,
      department: departmentId ? { id: String(departmentId), name: departmentText || '' } : null,
      manager: reportingManagerId ? { id: String(reportingManagerId), name: '' } : null,
      status,
      accountStatus: status,
    };
  }

  static async update(reqUser, employeeProfileId, data) {
    if (!this.canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to update employees.', 403);
    }

    const prismaClient = getPrisma();

    const existingRows = await prismaClient.$queryRawUnsafe(
      'SELECT id, name, designation, grade, departmentId, departmentText, isActive, joiningDate, employeeCode, basicSalary, allowances, deductions, reportingManagerId, worksSaturday FROM employees WHERE id = ? LIMIT 1',
      employeeProfileId
    );

    if (!existingRows || !existingRows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found.', 404);
    }

    const existing = existingRows[0];

    if (data.employeeCode !== undefined) {
      const nextCode = String(data.employeeCode || '').trim();
      if (!nextCode) {
        throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Employee code is required.', 400);
      }
      if (nextCode !== existing.employeeCode) {
        const duplicateRows = await prismaClient.$queryRawUnsafe(
          'SELECT id FROM employees WHERE employeeCode = ? AND id <> ? LIMIT 1',
          nextCode,
          employeeProfileId
        );
        if (duplicateRows && duplicateRows.length) {
          throw new AppError(AppErrorCodes.DUPLICATE_ENTRY, 'An employee with this code already exists.', 409);
        }
      }
    }

    if (data.departmentId !== undefined && data.departmentId) {
      const deptRows = await prismaClient.$queryRawUnsafe(
        'SELECT id, name FROM departments WHERE id = ? AND isActive = 1',
        data.departmentId
      );
      if (!deptRows || !deptRows.length) {
        throw new AppError(AppErrorCodes.INVALID_INPUT, 'Invalid department selected.', 400);
      }
    }

    const updates = [];
    const values = [];

    if (data.employeeCode !== undefined) {
      updates.push('employeeCode = ?');
      values.push(String(data.employeeCode).trim());
    }

    const firstName = data.firstName !== undefined ? String(data.firstName).trim() : null;
    const lastName = data.lastName !== undefined ? String(data.lastName).trim() : null;
    if (firstName !== null || lastName !== null) {
      const existingName = String(existing.name || '').trim().split(/\s+/);
      const nextFirst = firstName !== null ? firstName : (existingName[0] || '');
      const nextLast = lastName !== null ? lastName : existingName.slice(1).join(' ');
      // normalizeName collapses self-appended word blocks, so a value that
      // was already corrupted on disk recovers instead of compounding.
      updates.push('name = ?');
      values.push(normalizeName((nextFirst + ' ' + nextLast).trim()));
    }

    if (data.designation !== undefined) {
      updates.push('designation = ?');
      values.push(String(data.designation || '').trim());
    }

    if (data.designationId !== undefined && data.designation === undefined) {
      updates.push('designation = ?');
      values.push(String(data.designationId || '').trim());
    }

    if (data.grade !== undefined) {
      updates.push('grade = ?');
      values.push(String(data.grade || '').trim() || null);
    }

    // worksSaturday: HR marks an employee as contractually required to work
    // Saturdays. Drives the attendance classification (Saturday no longer a
    // weekly off -> LWP when unpunched) and the comp-off engine (Saturday
    // punches earn no credit).
    if (data.worksSaturday !== undefined) {
      updates.push('worksSaturday = ?');
      values.push(data.worksSaturday ? 1 : 0);
    }

    // Reporting manager is mandatory: it may be changed to a different valid
    // manager, but never cleared. A null/empty value is rejected here.
    if (data.reportingManagerId !== undefined) {
      if (!data.reportingManagerId || data.reportingManagerId === 0) {
        throw new AppError(
          AppErrorCodes.VALIDATION_ERROR,
          'A reporting manager is required and cannot be cleared.',
          400
        );
      }
      const managerRows = await prismaClient.$queryRawUnsafe(
        'SELECT id FROM employees WHERE id = ? LIMIT 1',
        Number(data.reportingManagerId)
      );
      if (!managerRows || !managerRows.length) {
        throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Invalid reporting manager selected.', 400);
      }
      if (Number(data.reportingManagerId) === Number(employeeProfileId)) {
        throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'An employee cannot be their own reporting manager.', 400);
      }
      // Prevent circular reporting chains
      const chainCheck = await prismaClient.$queryRawUnsafe(
        `WITH RECURSIVE chain AS (
           SELECT id, reportingManagerId FROM employees WHERE id = ?
           UNION ALL
           SELECT e.id, e.reportingManagerId FROM employees e
           INNER JOIN chain c ON e.id = c.reportingManagerId
         )
         SELECT id FROM chain WHERE id = ?`,
        Number(data.reportingManagerId),
        Number(employeeProfileId)
      );
      if (chainCheck && chainCheck.length > 0) {
        throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Circular reporting chain detected.', 400);
      }
      updates.push('reportingManagerId = ?');
      values.push(Number(data.reportingManagerId));
    }

    if (data.departmentId !== undefined) {
      if (!data.departmentId) {
        updates.push('departmentId = NULL');
        updates.push('departmentText = NULL');
      } else {
        const deptRows = await prismaClient.$queryRawUnsafe(
          'SELECT id, name FROM departments WHERE id = ? AND isActive = 1',
          data.departmentId
        );
        if (!deptRows || !deptRows.length) {
          throw new AppError(AppErrorCodes.INVALID_INPUT, 'Invalid department selected.', 400);
        }
        updates.push('departmentId = ?');
        values.push(Number(deptRows[0].id));
        updates.push('departmentText = ?');
        values.push(String(deptRows[0].name || ''));
      }
    }

    if (data.status !== undefined) {
      const status = String(data.status).toUpperCase();
      if (!['ACTIVE', 'INACTIVE', 'ON_LEAVE', 'SUSPENDED'].includes(status)) {
        throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Invalid employee status.', 400);
      }
      updates.push('isActive = ?');
      values.push(status === 'ACTIVE' ? 1 : 0);
    }

    if (data.joiningDate !== undefined) {
      const dateValue = new Date(data.joiningDate);
      if (Number.isNaN(dateValue.getTime())) {
        throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Invalid joining date.', 400);
      }
      updates.push('joiningDate = ?');
      values.push(dateValue.toISOString().slice(0, 10));
    }

    const numericUpdates = ['basicSalary', 'allowances', 'deductions'];
    for (const field of numericUpdates) {
      if (data[field] !== undefined && data[field] !== null && data[field] !== '') {
        const value = Number(data[field]);
        if (!Number.isFinite(value) || value < 0) {
          throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Invalid employee field: ' + field + '.', 400);
        }
        updates.push(field + ' = ?');
        values.push(value);
      }
    }

    if (updates.length === 0) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'No supported employee fields were provided.', 400);
    }

    updates.push('updatedAt = NOW(3)');
    const sql = 'UPDATE employees SET ' + updates.join(', ') + ' WHERE id = ?';
    values.push(employeeProfileId);

    const affected = await prismaClient.$executeRawUnsafe(sql, ...values);
    if (affected !== 1) {
      throw new AppError(AppErrorCodes.INTERNAL_ERROR, 'Employee update failed.', 500);
    }

    const updatedRows = await prismaClient.$queryRawUnsafe(
      'SELECT e.id, e.employeeCode, e.name, e.designation, e.grade, e.worksSaturday, e.userId, e.departmentId, e.reportingManagerId, e.isActive FROM employees e LEFT JOIN employees m ON m.id = e.reportingManagerId WHERE e.id = ? LIMIT 1',
      employeeProfileId
    );
    const updated = updatedRows && updatedRows[0];

    // Mirror into Prisma's employee_profiles so payslip / payroll can find us.
    void syncToEmployeeProfile(prismaClient, updated);

    // Sync leave balances — clear old ones and seed from selected types.
    if (data.leaveTypes) {
      await prismaClient.$executeRawUnsafe(
        'DELETE FROM leave_balances WHERE employeeId = ? AND year = ?',
        employeeProfileId, new Date().getFullYear()
      );
      if (data.leaveTypes.length) {
        await LeaveService.seedLeaveTypesForEmployee(employeeProfileId, data.leaveTypes);
      }
    }

    try {
      await prismaClient.auditLog.create({
        data: {
          actorId: String(reqUser.id),
          actorRole: reqUser.role,
          action: 'UPDATE_EMPLOYEE',
          entityType: 'Employee',
          entityId: String(employeeProfileId),
        },
      });
    } catch (err) {
      logger.warn('Audit log write failed', { action: 'UPDATE_EMPLOYEE', error: err.message });
    }

    logger.info('Employee updated', { employeeId: employeeProfileId, actorId: reqUser.id });

    return {
      id: String(updated.id),
      employeeCode: updated.employeeCode,
      firstName: String(updated.name || '').trim().split(/\s+/)[0] || '',
      lastName: String(updated.name || '').trim().split(/\s+/).slice(1).join(' '),
      designation: updated.designation ? { id: '', name: updated.designation } : null,
      grade: updated.grade || '',
      worksSaturday: Boolean(updated.worksSaturday),
      manager: updated.reportingManagerName ? { id: String(updated.reportingManagerId), name: updated.reportingManagerName } : null,
      department: updated.departmentId ? { id: String(updated.departmentId), name: updated.departmentText || '' } : null,
      joiningDate: updated.joiningDate,
      basicSalary: updated.basicSalary,
      allowances: updated.allowances,
      deductions: updated.deductions,
      status: updated.isActive ? 'ACTIVE' : 'INACTIVE',
    };
  }

  static async deactivate(reqUser, employeeProfileId) {
    if (!this.canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to deactivate employees.', 403);
    }

    const prismaClient = getPrisma();
    const existingRows = await prismaClient.$queryRawUnsafe(
      'SELECT id, isActive FROM employees WHERE id = ? LIMIT 1',
      employeeProfileId
    );

    if (!existingRows || !existingRows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found.', 404);
    }

    if (!existingRows[0].isActive) {
      throw new AppError(AppErrorCodes.CONFLICT, 'Employee is already deactivated.', 409);
    }

    const affected = await prismaClient.$executeRawUnsafe(
      'UPDATE employees SET isActive = 0, updatedAt = NOW(3) WHERE id = ?',
      employeeProfileId
    );

    if (affected !== 1) {
      throw new AppError(AppErrorCodes.INTERNAL_ERROR, 'Employee deactivation failed.', 500);
    }

    try {
      await prismaClient.auditLog.create({
        data: {
          actorId: String(reqUser.id),
          actorRole: reqUser.role,
          action: 'DEACTIVATE_EMPLOYEE',
          entityType: 'Employee',
          entityId: String(employeeProfileId),
        },
      });
    } catch (err) {
      logger.warn('Audit log write failed', { action: 'DEACTIVATE_EMPLOYEE', error: err.message });
    }

    logger.info('Employee deactivated', { employeeId: employeeProfileId, actorId: reqUser.id });

    return { id: String(employeeProfileId), status: 'INACTIVE' };
  }

  static async activate(reqUser, employeeProfileId) {
    if (!this.canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to activate employees.', 403);
    }

    const prismaClient = getPrisma();
    const existingRows = await prismaClient.$queryRawUnsafe(
      'SELECT id, isActive FROM employees WHERE id = ? LIMIT 1',
      employeeProfileId
    );

    if (!existingRows || !existingRows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found.', 404);
    }

    if (existingRows[0].isActive) {
      throw new AppError(AppErrorCodes.CONFLICT, 'Employee is already active.', 409);
    }

    const affected = await prismaClient.$executeRawUnsafe(
      'UPDATE employees SET isActive = 1, updatedAt = NOW(3) WHERE id = ?',
      employeeProfileId
    );

    if (affected !== 1) {
      throw new AppError(AppErrorCodes.INTERNAL_ERROR, 'Employee activation failed.', 500);
    }

    try {
      await prismaClient.auditLog.create({
        data: {
          actorId: String(reqUser.id),
          actorRole: reqUser.role,
          action: 'ACTIVATE_EMPLOYEE',
          entityType: 'Employee',
          entityId: String(employeeProfileId),
        },
      });
    } catch (err) {
      logger.warn('Audit log write failed', { action: 'ACTIVATE_EMPLOYEE', error: err.message });
    }

    logger.info('Employee activated', { employeeId: employeeProfileId, actorId: reqUser.id });

    return { id: String(employeeProfileId), status: 'ACTIVE' };
  }

  /**
   * Create and link a login account (users row + employee_profiles sync) for an
   * existing employee who was previously created without credentials.
   */
  static async provisionLogin(reqUser, employeeProfileId, { email, password }) {
    if (!this.canAccessAll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to provision employee logins.', 403);
    }

    const prismaClient = getPrisma();
    const empId = Number(employeeProfileId);
    const rows = await prismaClient.$queryRawUnsafe(
      'SELECT id, employeeCode, name, userId, departmentId, reportingManagerId, isActive FROM employees WHERE id = ? LIMIT 1',
      empId
    );
    if (!rows || !rows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found.', 404);
    }
    const emp = rows[0];
    if (emp.userId) {
      throw new AppError(AppErrorCodes.CONFLICT, 'This employee already has a linked login account.', 409);
    }

    const normalizedEmail = String(email || '').trim().toLowerCase();
    if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      throw new AppError(AppErrorCodes.INVALID_INPUT, 'A valid email address is required.', 400);
    }
    if (!password || String(password).length < 8) {
      throw new AppError(AppErrorCodes.INVALID_INPUT, 'Password must be at least 8 characters.', 400);
    }

    const dupUser = await prismaClient.$queryRawUnsafe(
      'SELECT id FROM users WHERE email = ? LIMIT 1',
      normalizedEmail
    );
    if (dupUser && dupUser.length) {
      throw new AppError(AppErrorCodes.DUPLICATE_ENTRY, 'An account with this email already exists.', 409);
    }

    const passwordHash = await hashPassword(password);
    await prismaClient.$executeRawUnsafe(
      "INSERT INTO users (name, email, passwordHash, role, isActive, createdAt, updatedAt) VALUES (?, ?, ?, 'EMPLOYEE', 1, NOW(3), NOW(3))",
      emp.name || normalizedEmail,
      normalizedEmail,
      passwordHash
    );
    const createdUsers = await prismaClient.$queryRawUnsafe(
      'SELECT id FROM users WHERE email = ? LIMIT 1',
      normalizedEmail
    );
    const newUserId = createdUsers && createdUsers.length ? Number(createdUsers[0].id) : null;
    if (!newUserId) {
      throw new AppError(AppErrorCodes.INTERNAL_ERROR, 'Login account creation failed.', 500);
    }

    await prismaClient.$executeRawUnsafe(
      'UPDATE employees SET userId = ?, updatedAt = NOW(3) WHERE id = ?',
      newUserId,
      empId
    );

    void syncToEmployeeProfile(prismaClient, { ...emp, userId: newUserId });

    try {
      await prismaClient.auditLog.create({
        data: {
          actorId: String(reqUser.id),
          actorRole: reqUser.role,
          action: 'PROVISION_EMPLOYEE_LOGIN',
          entityType: 'Employee',
          entityId: String(empId),
          metadata: JSON.stringify({ userId: newUserId, email: normalizedEmail }),
        },
      });
    } catch { /* audit_logs table is optional */ }

    logger.info('Provisioned login for existing employee', { employeeId: empId, userId: newUserId, actorId: reqUser.id });

    return {
      employeeId: String(empId),
      userId: String(newUserId),
      email: normalizedEmail,
    };
  }
}

module.exports = { EmployeeService };
