const { getPrisma } = require('./auth.service');
const { hashPassword } = require('../utils/password');
const { AuthService } = require('./auth.service');
const { moduleLogger } = require('../utils/logger');
const logger = moduleLogger('services.user-management.service');
const { AppError, AppErrorCodes } = require('../errors/AppError');
const { sendAccountCreatedEmail } = require('./email.service');
const { LeaveService } = require('./leave.service');

/**
 * Management of privileged accounts (HR Admin and Employee).
 *
 * Every query is raw SQL. The live `users` table differs from schema.prisma:
 * `id` is INT auto-increment, the role enum contains HR_MANAGER rather than HR,
 * and there are no profile tables. The Prisma model would therefore reject
 * writes against this deployment.
 *
 * A Super Admin may provision every role account. Nobody may deactivate a
 * Super Admin account through this path, since that would lock everyone out.
 */
class UserManagementService {
  /**
   * Lists accounts of the given roles.
   * @param {string[]} roles the roles to include
   */
  static async listByRoles(roles) {
    const prismaClient = getPrisma();

    const placeholders = roles.map(() => '?').join(', ');
    // The live table has no lastLoginAt column, so the login timestamp is not
    // selected here. Adding it would require a migration.
    // The live `employee_profiles` table has no `designation` column (only
    // `designationId`), so the designation is read from the `employees` table
    // alone. Referencing `ep.designation` would make the whole query fail,
    // which is what produced the "Failed to load accounts" error.
    const rows = await prismaClient.$queryRawUnsafe(
      'SELECT u.id, u.name, u.email, u.role, u.isActive, u.createdAt, ' +
        'COALESCE(e.employeeCode, ep.employeeCode) AS employeeCode, ' +
        'e.designation AS designation, ' +
        'm.name AS reportingManagerName ' +
        'FROM users u ' +
        'LEFT JOIN employees e ON e.userId = u.id ' +
        'LEFT JOIN employee_profiles ep ON ep.userId = u.id ' +
        'LEFT JOIN employees m ON m.id = COALESCE(e.reportingManagerId, ep.reportingManagerId) ' +
        'WHERE u.role IN (' + placeholders + ') ORDER BY u.createdAt DESC',
      ...roles
    );

    return rows.map((r) => ({
      id: String(r.id),
      name: r.name || '',
      email: r.email,
      role: r.role,
      isActive: Boolean(r.isActive),
      createdAt: r.createdAt,
      lastLoginAt: null,
      employeeCode: r.employeeCode || null,
      designation: r.designation || null,
      reportingManager: r.reportingManagerName || null,
    }));
  }

  /**
   * Creates an HR Admin, Employee or Super Admin account.
   */
  /**
   * Creates a user account and, for HR Admin and Employee roles, a linked
   * employee record.
   *
   * The Super Admin is a system user, not an employee: it never gets an
   * employee record or an employee code, so it is not provisionable through
   * this flow at all.
   *
   * The employee code is entered manually by the HR Admin — it is not
   * auto-generated, and it is not derived from or linked to the users-table
   * sequence. The code must be unique across all employees and, once set,
   * it cannot be changed.
   */
  static async create(actor, { name, email, password, role, employeeCode, designation, grade, reportingManager, joiningDate, leaveTypes }) {
    // Super Admin may only appoint HR Admin accounts — no Employee, no other
    // Super Admin. HR Admin in turn creates the Employee accounts.
    if (actor.role === 'SUPER_ADMIN' && role !== 'HR_ADMIN') {
      throw new AppError(
        AppErrorCodes.FORBIDDEN,
        'Super Admin can only create HR Admin accounts.',
        403
      );
    }
    if (actor.role === 'HR_ADMIN' && role !== 'EMPLOYEE') {
      throw new AppError(
        AppErrorCodes.FORBIDDEN,
        'HR Admin can only create Employee accounts.',
        403
      );
    }
    // The Super Admin is a system account, not an employee, and cannot be
    // minted by anyone through this flow.
    if (role === 'SUPER_ADMIN') {
      throw new AppError(
        AppErrorCodes.FORBIDDEN,
        'Super Admin accounts cannot be created through this flow.',
        403
      );
    }

    const prismaClient = getPrisma();

    // The employee code is mandatory and entered manually by the HR Admin.
    // It must not already be in use.
    const code = employeeCode && String(employeeCode).trim();
    if (!code) {
      throw new AppError(
        AppErrorCodes.VALIDATION_ERROR,
        'An employee code is required. Enter one manually — codes are not auto-generated.',
        400
      );
    }
    // Numbers only, minimum 3 digits (leading zeros allowed).
    if (!/^\d+$/.test(code) || code.length < 3) {
      throw new AppError(
        AppErrorCodes.VALIDATION_ERROR,
        'Employee code must be numeric and at least 3 digits (may start with 0).',
        400
      );
    }
    const dup = await prismaClient.$queryRawUnsafe(
      'SELECT id FROM employees WHERE employeeCode = ? LIMIT 1',
      code
    );
    if (dup && dup.length) {
      throw new AppError(
        AppErrorCodes.DUPLICATE_ENTRY,
        'An employee with this code already exists.',
        409
      );
    }

    // Resolve the reporting manager against the employees table.
    let reportingManagerId = null;
    let reportingManagerName = null;
    if (reportingManager && String(reportingManager).trim()) {
      const mgrRows = await prismaClient.$queryRawUnsafe(
        'SELECT id, name FROM employees WHERE name = ? LIMIT 1',
        String(reportingManager).trim()
      );
      if (mgrRows && mgrRows.length) {
        reportingManagerId = Number(mgrRows[0].id);
        reportingManagerName = mgrRows[0].name;
      }
    }

    // The manager is optional: a founder / top-level employee has nobody
    // above them. Approvals and notifications fall back to HR Admins, and
    // the field stays settable later through the update flow.

    const existing = await prismaClient.$queryRaw`
      SELECT id FROM users WHERE email = ${email} LIMIT 1
    `;
    if (existing.length) {
      throw new AppError(
        AppErrorCodes.DUPLICATE_ENTRY,
        'An account with this email already exists.',
        409
      );
    }

    let finalPassword = password;
    if (!finalPassword) {
      const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*';
      for (let i = 0; i < 12; i++) {
        finalPassword += chars.charAt(Math.floor(Math.random() * chars.length));
      }
    }

    // The live employees table has NOT NULL designation, so a blank value
    // must fall back to a default rather than inserting NULL.
    const finalDesignation = (designation && String(designation).trim()) || 'Employee';
    const finalGrade = (grade && String(grade).trim()) || null;
    const passwordHash = await hashPassword(finalPassword);

    const created = await prismaClient.$executeRaw`
      INSERT INTO users (name, email, passwordHash, role, isActive, createdAt, updatedAt)
      VALUES (${name}, ${email}, ${passwordHash}, ${role}, 1, NOW(3), NOW(3))
    `;

    const rows = await prismaClient.$queryRaw`
      SELECT id, name, email, role, isActive, createdAt FROM users WHERE email = ${email} LIMIT 1
    `;
    const user = rows[0];

    // Date of joining: a validated `YYYY-MM-DD` from the form, or today as
    // the fallback. The live `joiningDate` column is a NOT NULL DATE.
    const joinDate =
      joiningDate && /^\d{4}-\d{2}-\d{2}$/.test(String(joiningDate))
        ? String(joiningDate).slice(0, 10)
        : new Date().toISOString().slice(0, 10);

    // Both HR Admin and Employee accounts get a linked employee record with
    // the manually-entered code above.
    //
    // deviceEnrollNo is the legacy biometric-device slot and is nullable: the
    // employee code is the identifier everywhere else, so an
    // account-provisioned employee is simply created without one.
    await prismaClient.$executeRawUnsafe(
      `INSERT INTO employees
        (employeeCode, name, designation, grade, joiningDate, deviceEnrollNo,
         basicSalary, allowances, deductions, isActive, userId,
         reportingManagerId, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, NULL, 0, 0, 0, 1, ?, ?, NOW(3), NOW(3))`,
      code, name, finalDesignation, finalGrade, joinDate, Number(user.id), reportingManagerId
    );

    // Configure the leave types this employee is entitled to, via the shared
    // seeding helper (same one /employees uses) so both paths stay in sync.
    let leaveTypesCreated = 0;
    if (Array.isArray(leaveTypes) && leaveTypes.length) {
      const empRow = await prismaClient.$queryRawUnsafe(
        'SELECT id FROM employees WHERE employeeCode = ? LIMIT 1',
        code
      );
      if (empRow.length) {
        leaveTypesCreated = await LeaveService.seedLeaveTypesForEmployee(Number(empRow[0].id), leaveTypes);
      }
    }

    await AuthService.logAudit(
      String(actor.id),
      actor.role,
      'CREATE_USER',
      'User',
      String(user.id)
    );
    logger.info('Privileged account created', {
      actorId: actor.id,
      newUserId: user.id,
      role,
      employeeCode: code,
      joiningDate: joinDate,
      leaveTypesCreated,
    });

    try {
      await sendAccountCreatedEmail(email, name, finalPassword, role);
    } catch (emailErr) {
      logger.warn('Account creation email failed to send', {
        error: emailErr.message,
        email,
        role,
      });
    }

    return {
      id: String(user.id),
      name: user.name || '',
      email: user.email,
      role: user.role,
      joiningDate: joinDate,
      leaveTypesCreated,
      isActive: Boolean(user.isActive),
      createdAt: user.createdAt,
      employeeCode: code,
      designation: finalDesignation,
      reportingManager: reportingManagerName,
    };
  }

  /**
   * Activates or deactivates an account. A Super Admin cannot be deactivated,
   * which would lock everyone out of the system.
   */
  static async setActive(actor, userId, isActive) {
    const prismaClient = getPrisma();

    const rows = await prismaClient.$queryRaw`
      SELECT id, role FROM users WHERE id = ${Number(userId)} LIMIT 1
    `;
    if (!rows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Account not found.', 404);
    }
    if (rows[0].role === 'SUPER_ADMIN') {
      throw new AppError(
        AppErrorCodes.FORBIDDEN,
        'The Super Admin account cannot be deactivated.',
        403
      );
    }
    if (Number(rows[0].id) === Number(actor.id)) {
      throw new AppError(
        AppErrorCodes.FORBIDDEN,
        'You cannot deactivate your own account.',
        403
      );
    }
    // HR Admin can only toggle Employee accounts, not HR Admin or Super Admin
    if (actor.role === 'HR_ADMIN' && rows[0].role !== 'EMPLOYEE') {
      throw new AppError(
        AppErrorCodes.FORBIDDEN,
        'HR Admin can only manage Employee accounts.',
        403
      );
    }

    await prismaClient.$executeRaw`
      UPDATE users SET isActive = ${isActive ? 1 : 0}, updatedAt = NOW(3) WHERE id = ${Number(userId)}
    `;

    // Deactivating must also end any live session for that account.
    if (!isActive) {
      await prismaClient.$executeRaw`
        UPDATE refresh_tokens SET revokedAt = NOW(3)
        WHERE userId = ${Number(userId)} AND revokedAt IS NULL
      `;
    }

    await AuthService.logAudit(
      String(actor.id),
      actor.role,
      isActive ? 'ACTIVATE_USER' : 'DEACTIVATE_USER',
      'User',
      String(userId)
    );
    logger.info('Account status changed', { actorId: actor.id, targetId: userId, isActive });

    return { id: String(userId), isActive };
  }

  /**
   * Sets a new password for any user account.
   *
   * The Super Admin may reset any account, including HR Admins (and their own,
   * which is how a locked-out Super Admin recovers through the UI). An HR
   * Admin may only reset Employee accounts — mirroring the setActive rules.
   *
   * The password change revokes every live session for the target, so an
   * old password (or a stolen refresh token) stops working immediately.
   */
  static async resetPassword(actor, userId, password) {
    const prismaClient = getPrisma();

    const rows = await prismaClient.$queryRaw`
      SELECT id, role, name, email FROM users WHERE id = ${Number(userId)} LIMIT 1
    `;
    if (!rows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Account not found.', 404);
    }
    const target = rows[0];

    // HR Admin can only reset Employee accounts, not HR Admin / Super Admin.
    if (actor.role === 'HR_ADMIN' && target.role !== 'EMPLOYEE') {
      throw new AppError(
        AppErrorCodes.FORBIDDEN,
        'HR Admin can only reset Employee passwords.',
        403
      );
    }

    const hash = await hashPassword(password);
    await prismaClient.$executeRaw`
      UPDATE users SET passwordHash = ${hash}, updatedAt = NOW(3) WHERE id = ${Number(userId)}
    `;

    // End every live session for the target so the old password stops working.
    await prismaClient.$executeRaw`
      UPDATE refresh_tokens SET revokedAt = NOW(3)
      WHERE userId = ${Number(userId)} AND revokedAt IS NULL
    `;

    await AuthService.logAudit(
      String(actor.id),
      actor.role,
      'RESET_USER_PASSWORD',
      'User',
      String(userId)
    );
    logger.info('User password reset', { actorId: actor.id, targetId: userId, targetRole: target.role });

    return { id: String(userId), message: 'Password updated. The user must sign in again.' };
  }

  /**
   * Deletes an account and its linked employee record.
   *
   * This is the "stale entry" path: an orphaned login (a `users` row with no
   * matching `employees` row, or an employee record whose login was never
   * linked) that shows up in Accounts but is unreachable from Employee
   * Details. The delete is ordered so every foreign key resolves before the
   * rows it protects disappear:
   *
   *   1. employee_profiles  — the payroll family (records, payslips, salary
   *      structures, WFH, corrections) cascades off this row.
   *   2. employees          — attendance, leave balances, comp-off, expense
   *      claims all cascade; headId / reportingManager are SET NULL.
   *   3. users              — refresh tokens + notifications cascade; the
   *      linked employees.employeeCode slot is already gone.
   *
   * The Super Admin may delete any HR Admin / Employee account. An HR Admin
   * may only delete Employee accounts (mirroring the setActive / reset
   * rules). A Super Admin is never deleted, which would lock everyone out.
   */
  static async remove(actor, userId) {
    const prismaClient = getPrisma();
    const targetId = Number(userId);

    const rows = await prismaClient.$queryRaw`
      SELECT id, role, email FROM users WHERE id = ${targetId} LIMIT 1
    `;
    if (!rows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Account not found.', 404);
    }
    const target = rows[0];

    if (target.role === 'SUPER_ADMIN') {
      throw new AppError(
        AppErrorCodes.FORBIDDEN,
        'The Super Admin account cannot be deleted.',
        403
      );
    }
    // No one may delete their own account through this path.
    if (Number(target.id) === Number(actor.id)) {
      throw new AppError(
        AppErrorCodes.FORBIDDEN,
        'You cannot delete your own account.',
        403
      );
    }
    // HR Admin is limited to Employee accounts, not HR Admins.
    if (actor.role === 'HR_ADMIN' && target.role !== 'EMPLOYEE') {
      throw new AppError(
        AppErrorCodes.FORBIDDEN,
        'HR Admin can only delete Employee accounts.',
        403
      );
    }

    await prismaClient.$transaction(async (tx) => {
      // 1. Drop the payroll-facing profile first so its cascades clear.
      await tx.$executeRawUnsafe(
        'DELETE FROM employee_profiles WHERE userId = ?',
        targetId
      );
      // 2. Drop the legacy employee record (attendance / leave / comp-off /
      //    expense claims cascade; manager references SET NULL).
      await tx.$executeRawUnsafe(
        'DELETE FROM employees WHERE userId = ?',
        targetId
      );
      // 3. Drop the login account last (refresh tokens + notifications cascade).
      await tx.$executeRawUnsafe(
        'DELETE FROM users WHERE id = ?',
        targetId
      );
    });

    await AuthService.logAudit(
      String(actor.id),
      actor.role,
      'DELETE_USER',
      'User',
      String(target.id)
    );
    logger.info('Account deleted', { actorId: actor.id, targetId: target.id, targetRole: target.role });

    return {
      id: String(target.id),
      message: 'Account and linked employee record deleted.',
      email: target.email,
    };
  }

  /**
   * Update an existing user's role.
   * - SUPER_ADMIN may assign EMPLOYEE, HR_ADMIN, or SUPER_ADMIN (cannot demote self).
   * - HR_ADMIN may assign EMPLOYEE or HR_ADMIN (cannot modify SUPER_ADMIN or promote to SUPER_ADMIN).
   */
  static async setRole(actor, targetUserId, newRole) {
    const allowed = ['EMPLOYEE', 'HR_ADMIN', 'SUPER_ADMIN'];
    const normalized = String(newRole || '').toUpperCase();
    if (!allowed.includes(normalized)) {
      throw new AppError(AppErrorCodes.INVALID_INPUT, 'Role must be EMPLOYEE, HR_ADMIN, or SUPER_ADMIN.', 400);
    }

    const prismaClient = getPrisma();
    const targetId = Number(targetUserId);
    const rows = await prismaClient.$queryRawUnsafe(
      'SELECT id, name, email, role FROM users WHERE id = ? LIMIT 1',
      targetId
    );
    if (!rows || !rows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Account not found.', 404);
    }
    const target = rows[0];

    if (actor.role !== 'SUPER_ADMIN') {
      if (target.role === 'SUPER_ADMIN' || normalized === 'SUPER_ADMIN') {
        throw new AppError(
          AppErrorCodes.FORBIDDEN,
          'Only Super Admin can assign or modify the Super Admin role.',
          403
        );
      }
    }
    if (Number(actor.id) === targetId && normalized !== actor.role) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You cannot change your own role.', 403);
    }

    await prismaClient.$executeRawUnsafe(
      'UPDATE users SET role = ?, updatedAt = NOW(3) WHERE id = ?',
      normalized,
      targetId
    );

    await AuthService.logAudit(
      String(actor.id),
      actor.role,
      'CHANGE_USER_ROLE',
      'User',
      String(targetId),
      JSON.stringify({ previousRole: target.role, newRole: normalized })
    );
    logger.info('User role updated', { actorId: actor.id, targetId, previousRole: target.role, newRole: normalized });

    return { id: String(targetId), role: normalized };
  }
}

module.exports = { UserManagementService };
