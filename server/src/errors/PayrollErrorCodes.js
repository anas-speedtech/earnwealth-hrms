const PayrollErrorCodes = Object.freeze({
  SALARY_STRUCTURE_NOT_FOUND: 'SALARY_STRUCTURE_NOT_FOUND',
  SALARY_STRUCTURE_EXISTS: 'SALARY_STRUCTURE_EXISTS',
  SALARY_STRUCTURE_INACTIVE: 'SALARY_STRUCTURE_INACTIVE',
  PAYROLL_NOT_FOUND: 'PAYROLL_NOT_FOUND',
  PAYROLL_LOCKED: 'PAYROLL_LOCKED',
  PAYROLL_NOT_APPROVED: 'PAYROLL_NOT_APPROVED',
  PAYROLL_ALREADY_EXISTS: 'PAYROLL_ALREADY_EXISTS',
  PAYROLL_NO_COMPONENTS: 'PAYROLL_NO_COMPONENTS',
  PAYSLIP_NOT_FOUND: 'PAYSLIP_NOT_FOUND',
  PAYSLIP_ALREADY_EXISTS: 'PAYSLIP_ALREADY_EXISTS',
  INVALID_PERIOD: 'INVALID_PERIOD',
  PAYROLL_APPROVAL_FAILED: 'PAYROLL_APPROVAL_FAILED',
  PAYROLL_REJECTION_FAILED: 'PAYROLL_REJECTION_FAILED',
  // Statutory CTC v3: the CTC could not be decomposed into Gross + employer
  // contributions within tolerance (algebraic reconciliation failed).
  CTC_RECONCILE_MISMATCH: 'CTC_RECONCILE_MISMATCH',
  // Simplify-PT: PT could not be priced (gender / work state / slabs
  // missing). The record is frozen at approval & payslip generation until HR
  // fixes the missing input — a silent 0 PT must not ship on a payslip.
  PT_NOT_CALCULATED: 'PT_NOT_CALCULATED',
});

module.exports = { PayrollErrorCodes };
