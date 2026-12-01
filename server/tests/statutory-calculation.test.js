const { PayrollService } = require('../src/services/payroll.service');

// Statutory CTC v3: applyStatutoryComponents is the single source of truth.
// Signature: (prismaClient, profile, components, fullMonthGross, month, year, rules?)
// PF/ESIC amounts are computed on the (possibly prorated) EARNED amounts;
// ESIC eligibility is tested on fullMonthGross.

function makePrisma(settings = []) {
  return {
    payrollStatutorySetting: { findMany: jest.fn().mockResolvedValue(settings) },
    $queryRawUnsafe: jest.fn().mockResolvedValue([]),
  };
}

describe('statutory components (single source of truth)', () => {
  test('PF on the statutory wage formula: min(max(Basic, 50% of Gross), 25000 cap), 12% both sides', async () => {
    const prisma = makePrisma([{
      id: 1, statutoryType: 'EPF', stateCode: null, employeeRate: 12, employerRate: 12, wageCeiling: 25000,
    }]);
    const components = [
      { name: 'Basic Salary', type: 'EARNING', amount: 30000, sortOrder: 1 },
      { name: 'House Rent Allowance', type: 'EARNING', amount: 10000, sortOrder: 2 },
    ];
    const result = await PayrollService.applyStatutoryComponents(prisma, { pfApplicable: true }, components, 40000, 4, 2026);
    // Gross = 40000; 50% floor = 20000 < Basic 30000 -> wage = min(30000, 25000) = 25000 -> 3000.
    expect(result.components).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'Provident Fund (Employee)', type: 'DEDUCTION', amount: 3000 }),
      expect.objectContaining({ name: 'Provident Fund (Employer)', type: 'MEMO', amount: 3000 }),
    ]));
    // Gross 40000 > 21000 ceiling and no carry-over -> no ESIC rows.
    expect(result.components.find((c) => c.name === 'ESI (Employee)')).toBeUndefined();
    // PT: no stateCode -> skipped, and the skip is a VISIBLE warning, not a silent 0.
    expect(result.warnings.join(' ')).toMatch(/Professional Tax/);
  });

  test('PF respects the 50%-of-Gross floor when Basic is below half of Gross', async () => {
    const prisma = makePrisma();
    // Basic 8000, Gross 20000 -> 50% of Gross = 10000 > Basic -> wage = 10000 -> PF 1200.
    const components = [
      { name: 'Basic Salary', type: 'EARNING', amount: 8000, sortOrder: 1 },
      { name: 'Other', type: 'EARNING', amount: 12000, sortOrder: 2 },
    ];
    const result = await PayrollService.applyStatutoryComponents(prisma, {}, components, 20000, 5, 2026);
    expect(result.components.find((c) => c.name === 'Provident Fund (Employee)')).toEqual(
      expect.objectContaining({ type: 'DEDUCTION', amount: 1200 }));
  });

  test('pfOnActualBasic switches the PF wage base to Basic alone', async () => {
    const prisma = makePrisma();
    const components = [
      { name: 'Basic Salary', type: 'EARNING', amount: 8000, sortOrder: 1 },
      { name: 'Other', type: 'EARNING', amount: 12000, sortOrder: 2 },
    ];
    const result = await PayrollService.applyStatutoryComponents(prisma, { pfOnActualBasic: true }, components, 20000, 5, 2026);
    expect(result.components.find((c) => c.name === 'Provident Fund (Employee)')).toEqual(
      expect.objectContaining({ amount: 960 })); // 8000 * 12%
  });

  test('ESIC is derived from Gross (<= 21000), ceiled to whole rupees, employer part as MEMO', async () => {
    const prisma = makePrisma([{
      id: 2, statutoryType: 'ESI', stateCode: null, employeeRate: 0.75, employerRate: 3.25, wageCeiling: 21000,
    }]);
    const components = [{ name: 'Basic Salary', type: 'EARNING', amount: 20000, sortOrder: 1 }];
    const result = await PayrollService.applyStatutoryComponents(prisma, {}, components, 20000, 5, 2026);
    const emp = result.components.find((c) => c.name === 'ESI (Employee)');
    const emr = result.components.find((c) => c.name === 'ESI (Employer)');
    expect(emp).toEqual(expect.objectContaining({ type: 'DEDUCTION', amount: 150 })); // ceil(20000*0.75%)
    expect(emr).toEqual(expect.objectContaining({ type: 'MEMO', amount: 650 })); // ceil(20000*3.25%)
    expect(result.esic.applies).toBe(true);
  });

  test('ESIC contribution-period carry-over: prior-period ESI keeps it applied above the ceiling', async () => {
    const prisma = makePrisma();
    prisma.$queryRawUnsafe.mockResolvedValue([{ id: 1 }]); // a prior Apr–Sep run had ESI>0
    const components = [{ name: 'Basic Salary', type: 'EARNING', amount: 25000, sortOrder: 1 }];
    const result = await PayrollService.applyStatutoryComponents(prisma, { employeeId: 7 }, components, 25000, 6, 2026);
    expect(result.components.find((c) => c.name === 'ESI (Employee)')).toBeDefined();
    expect(result.warnings.join(' ')).toMatch(/contribution-period/);
  });

  test('manual esiOverride OFF conflicts with a derived "applies" and warns', async () => {
    const prisma = makePrisma();
    const components = [{ name: 'Basic Salary', type: 'EARNING', amount: 20000, sortOrder: 1 }];
    const result = await PayrollService.applyStatutoryComponents(prisma, { esiOverride: 'OFF' }, components, 20000, 5, 2026);
    expect(result.components.find((c) => c.name === 'ESI (Employee)')).toBeUndefined();
    expect(result.warnings.join(' ')).toMatch(/override conflict/);
  });

  test('stale structural PF/ESI deduction rows are not double-counted', async () => {
    const prisma = makePrisma();
    const components = [
      { name: 'Basic Salary', type: 'EARNING', amount: 20000, sortOrder: 1 },
      { name: 'Provident Fund', type: 'DEDUCTION', amount: 2400, sortOrder: 5 }, // stale structural row
      { name: 'Provident Fund (Employee)', type: 'DEDUCTION', amount: 0, sortOrder: 900 },
    ];
    const result = await PayrollService.applyStatutoryComponents(prisma, {}, components, 20000, 5, 2026);
    const emp = result.components.filter((c) => c.name === 'Provident Fund (Employee)' && c.type === 'DEDUCTION');
    expect(emp).toHaveLength(1);
    expect(emp[0].amount).toBe(2400);
  });

  test('prorates earnings only and leaves deductions to statutory calculation', () => {
    const result = PayrollService.prorateEarnings([
      { name: 'Basic Salary', type: 'EARNING', amount: 30000 },
      { name: 'Loan EMI', type: 'DEDUCTION', amount: 1000 },
    ], { prorationFactor: 0.5 });
    expect(result[0].amount).toBe(15000);
    expect(result[1].amount).toBe(1000);
  });
});
