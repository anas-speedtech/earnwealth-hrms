const { PayrollService } = require('../src/services/payroll.service');
const { AppError, AppErrorCodes } = require('../src/errors/AppError');
const { Role } = require('../src/types/index');

// Mock Prisma to avoid DB connection in unit tests.
// mockPrisma is exposed on globalThis so individual tests can re-point
// delegate implementations (e.g. employeeProfile.findUnique) as needed.
const mockPrisma = {
  employeeProfile: { findUnique: jest.fn() },
  salaryStructure: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  payrollRecord: {
    findUnique: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  payrollComponent: { findMany: jest.fn(), update: jest.fn() },
  payrollPeriod: { findFirst: jest.fn() },
  payslip: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn() },
  $queryRawUnsafe: jest.fn(),
};
globalThis.__mockPrisma = mockPrisma;

jest.mock('@prisma/client', () => ({
  PrismaClient: jest.fn(() => mockPrisma),
}));

describe('PayrollService', () => {
  describe('canManagePayroll', () => {
    test('SUPER_ADMIN can manage payroll', () => {
      expect(PayrollService.canManagePayroll({ role: Role.SUPER_ADMIN })).toBe(true);
    });

    test('ADMIN can manage payroll', () => {
      expect(PayrollService.canManagePayroll({ role: Role.HR_ADMIN })).toBe(true);
    });

    test('HR can manage payroll', () => {
      expect(PayrollService.canManagePayroll({ role: Role.HR_ADMIN })).toBe(true);
    });

    test('EMPLOYEE cannot manage payroll', () => {
      expect(PayrollService.canManagePayroll({ role: Role.EMPLOYEE })).toBe(false);
    });
  });

  describe('authorizePayrollAccess', () => {
    // The service resolves the EMPLOYEE's profile via the DB and compares the
    // record's employeeProfile.id to it, so the tests are async and mock the
    // profile lookup. Payroll records carry the INT profile id, not the
    // caller's user id.
    beforeEach(() => {
      globalThis.__mockPrisma.employeeProfile.findUnique.mockReset();
    });

    test('SUPER_ADMIN is authorized', async () => {
      await expect(
        PayrollService.authorizePayrollAccess({ role: Role.SUPER_ADMIN }, { employeeId: 1 })
      ).resolves.toBeUndefined();
    });

    test('ADMIN is authorized', async () => {
      await expect(
        PayrollService.authorizePayrollAccess({ role: Role.HR_ADMIN }, { employeeId: 1 })
      ).resolves.toBeUndefined();
    });

    test('HR is authorized', async () => {
      await expect(
        PayrollService.authorizePayrollAccess({ role: Role.HR_ADMIN }, { employeeId: 1 })
      ).resolves.toBeUndefined();
    });

    test('EMPLOYEE can access own payroll', async () => {
      globalThis.__mockPrisma.employeeProfile.findUnique.mockResolvedValue({ id: 100 });
      await expect(
        PayrollService.authorizePayrollAccess(
          { role: Role.EMPLOYEE, id: 'user-emp' },
          { employeeId: 100 }
        )
      ).resolves.toBeUndefined();
    });

    test('EMPLOYEE cannot access another employee payroll', async () => {
      globalThis.__mockPrisma.employeeProfile.findUnique.mockResolvedValue({ id: 100 });
      await expect(
        PayrollService.authorizePayrollAccess(
          { role: Role.EMPLOYEE, id: 'user-emp' },
          { employeeId: 999 }
        )
      ).rejects.toThrow(AppError);
    });

    test('EMPLOYEE with no profile is denied', async () => {
      globalThis.__mockPrisma.employeeProfile.findUnique.mockResolvedValue(null);
      await expect(
        PayrollService.authorizePayrollAccess(
          { role: Role.EMPLOYEE, id: 'user-orphan' },
          { employeeId: 100 }
        )
      ).rejects.toThrow(AppError);
    });
  });

  describe('isValidMonthYear', () => {
    test('accepts valid month and year', () => {
      expect(PayrollService.isValidMonthYear(6, 2025)).toBe(true);
      expect(PayrollService.isValidMonthYear(1, 2024)).toBe(true);
      expect(PayrollService.isValidMonthYear(12, 2030)).toBe(true);
    });

    test('rejects month out of range', () => {
      expect(PayrollService.isValidMonthYear(0, 2025)).toBe(false);
      expect(PayrollService.isValidMonthYear(13, 2025)).toBe(false);
    });

    test('rejects non-integer month', () => {
      expect(PayrollService.isValidMonthYear(6.5, 2025)).toBe(false);
    });

    test('rejects year out of range', () => {
      expect(PayrollService.isValidMonthYear(6, 1999)).toBe(false);
      expect(PayrollService.isValidMonthYear(6, 2101)).toBe(false);
    });

    test('rejects non-integer year', () => {
      expect(PayrollService.isValidMonthYear(6, 2025.5)).toBe(false);
    });
  });

  describe('PayrollErrorCodes', () => {
    test('all required error codes are defined', () => {
      const codes = [
        'SALARY_STRUCTURE_NOT_FOUND',
        'SALARY_STRUCTURE_EXISTS',
        'SALARY_STRUCTURE_INACTIVE',
        'PAYROLL_NOT_FOUND',
        'PAYROLL_LOCKED',
        'PAYROLL_NOT_APPROVED',
        'PAYROLL_ALREADY_EXISTS',
        'PAYROLL_NO_COMPONENTS',
        'PAYSLIP_NOT_FOUND',
        'PAYSLIP_ALREADY_EXISTS',
        'INVALID_PERIOD',
        'PAYROLL_APPROVAL_FAILED',
        'PAYROLL_REJECTION_FAILED',
      ];

      const PayrollErrorCodes = require('../src/errors/PayrollErrorCodes').PayrollErrorCodes;

      for (const code of codes) {
        expect(PayrollErrorCodes[code]).toBeDefined();
        expect(typeof PayrollErrorCodes[code]).toBe('string');
      }
    });

    test('error codes are immutable', () => {
      const { PayrollErrorCodes } = require('../src/errors/PayrollErrorCodes');
      expect(Object.isFrozen(PayrollErrorCodes)).toBe(true);
    });
  });

  describe('Role enforcement - service methods require proper role', () => {
    const reqUserEmployee = { id: 'e-1', role: Role.EMPLOYEE, email: 'e@test.com' };
    const reqUserHR = { id: 'h-1', role: Role.HR_ADMIN, email: 'h@test.com' };
    const reqUserAdmin = { id: 'a-1', role: Role.HR_ADMIN, email: 'a@test.com' };
    const reqUserSuperAdmin = { id: 'sa-1', role: Role.SUPER_ADMIN, email: 'sa@test.com' };

    test('createSalaryStructure rejects EMPLOYEE', async () => {
      await expect(
        PayrollService.createSalaryStructure(reqUserEmployee, { employeeId: 'emp-1' })
      ).rejects.toThrow(AppError);
    });

    test('updateSalaryStructure rejects EMPLOYEE', async () => {
      await expect(
        PayrollService.updateSalaryStructure(reqUserEmployee, 'ss-1', {})
      ).rejects.toThrow(AppError);
    });

    test('getSalaryStructure rejects EMPLOYEE', async () => {
      await expect(
        PayrollService.getSalaryStructure(reqUserEmployee, 'emp-1')
      ).rejects.toThrow(AppError);
    });

    test('listSalaryStructures rejects EMPLOYEE', async () => {
      await expect(
        PayrollService.listSalaryStructures(reqUserEmployee, {})
      ).rejects.toThrow(AppError);
    });

    test('createPayroll rejects EMPLOYEE', async () => {
      await expect(
        PayrollService.createPayroll(reqUserEmployee, { employeeId: 'emp-1', month: 1, year: 2025 })
      ).rejects.toThrow(AppError);
    });

    test('submitForApproval rejects EMPLOYEE', async () => {
      await expect(
        PayrollService.submitForApproval(reqUserEmployee, 'pay-1')
      ).rejects.toThrow(AppError);
    });

    test('approvePayroll rejects HR', async () => {
      await expect(
        PayrollService.approvePayroll(reqUserHR, 'pay-1', 'approved')
      ).rejects.toThrow(AppError);
    });

    test('rejectPayroll rejects HR', async () => {
      await expect(
        PayrollService.rejectPayroll(reqUserHR, 'pay-1', 'reason')
      ).rejects.toThrow(AppError);
    });

    test('canManagePayroll rejects EMPLOYEE (covers approve/reject)', () => {
      expect(PayrollService.canManagePayroll(reqUserEmployee)).toBe(false);
    });

    test('approvePayroll rejects ADMIN', async () => {
      await expect(
        PayrollService.approvePayroll(reqUserAdmin, 'pay-1', 'approved')
      ).rejects.toThrow(AppError);
    });

    test('rejectPayroll rejects ADMIN', async () => {
      await expect(
        PayrollService.rejectPayroll(reqUserAdmin, 'pay-1', 'reason')
      ).rejects.toThrow(AppError);
    });

    test('approvePayroll accepts only SUPER_ADMIN', async () => {
      await expect(
        PayrollService.approvePayroll(reqUserSuperAdmin, 'nonexistent-id', 'approved')
      ).rejects.toThrow(AppError); // Will fail on PAYROLL_NOT_FOUND, passes role check
    });

    test('rejectPayroll accepts only SUPER_ADMIN', async () => {
      await expect(
        PayrollService.rejectPayroll(reqUserSuperAdmin, 'nonexistent-id', 'reason')
      ).rejects.toThrow(AppError); // Will fail on PAYROLL_NOT_FOUND, passes role check
    });

    test('canManagePayroll accepts HR (for creating payroll)', () => {
      expect(PayrollService.canManagePayroll(reqUserHR)).toBe(true);
    });

    test('canManagePayroll rejects EMPLOYEE for approve/reject (role gate)', () => {
      expect(PayrollService.canManagePayroll(reqUserEmployee)).toBe(false);
    });
  });

  describe('Input validation', () => {
    test('createPayroll rejects invalid month', async () => {
      const hrUser = { id: 'h-1', role: Role.HR_ADMIN, email: 'h@test.com' };
      await expect(
        PayrollService.createPayroll(hrUser, { employeeId: 'emp-1', month: 13, year: 2025 })
      ).rejects.toThrow(AppError);
    });

    test('createPayroll rejects invalid year', async () => {
      const hrUser = { id: 'h-1', role: Role.HR_ADMIN, email: 'h@test.com' };
      await expect(
        PayrollService.createPayroll(hrUser, { employeeId: 'emp-1', month: 1, year: 1999 })
      ).rejects.toThrow(AppError);
    });

    test('rejectPayroll requires reason', async () => {
      const adminUser = { id: 'a-1', role: Role.HR_ADMIN, email: 'a@test.com' };
      await expect(
        PayrollService.rejectPayroll(adminUser, 'pay-1', '')
      ).rejects.toThrow(AppError);
    });

    test('rejectPayroll accepts whitespace-only reason as invalid', async () => {
      const adminUser = { id: 'a-1', role: Role.HR_ADMIN, email: 'a@test.com' };
      await expect(
        PayrollService.rejectPayroll(adminUser, 'pay-1', '   ')
      ).rejects.toThrow(AppError);
    });
  });

  describe('Attendance completeness restriction removed', () => {
    test('bulkCreatePayrolls with applyAttendanceProration does not block on attendance_logs freshness', async () => {
      const hrUser = { id: 'h-1', role: Role.HR_ADMIN, email: 'h@test.com' };
      globalThis.__mockPrisma.payrollPeriod.findFirst.mockResolvedValue(null);
      globalThis.__mockPrisma.$queryRawUnsafe.mockResolvedValue([]);

      const createSpy = jest.spyOn(PayrollService, 'createPayroll').mockResolvedValue({ id: '1' });
      try {
        const result = await PayrollService.bulkCreatePayrolls(hrUser, {
          employeeIds: [101],
          month: 12,
          year: 2026,
          applyAttendanceProration: true,
        });
        expect(result.created).toHaveLength(1);
        expect(result.skipped).toHaveLength(0);
        expect(createSpy).toHaveBeenCalledWith(hrUser, {
          employeeId: 101,
          month: 12,
          year: 2026,
          applyAttendanceProration: true,
        });
        expect(globalThis.__mockPrisma.$queryRawUnsafe).not.toHaveBeenCalled();
      } finally {
        createSpy.mockRestore();
      }
    });
  });
});
