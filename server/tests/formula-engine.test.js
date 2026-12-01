const { PayrollFormulaEngine } = require('../src/services/formula-engine');

describe('PayrollFormulaEngine', () => {
  test('evaluates controlled arithmetic and percentages', () => {
    expect(PayrollFormulaEngine.evaluate('BASIC * 50% + 100', { BASIC: 20000 })).toBe(10100);
  });

  test('does not execute arbitrary JavaScript', () => {
    expect(() => PayrollFormulaEngine.evaluate('process.exit(1)', {})).toThrow(/Invalid character|Unknown component/);
  });

  test('finds formula dependencies', () => {
    expect(PayrollFormulaEngine.dependencies('BASIC + HRA + MONTHLY_CTC')).toEqual(['BASIC', 'HRA']);
  });

  // ---- Statutory tier/cap built-ins (IF / MIN / MAX + comparisons) ----

  test('PF tier: Basic<=25000 -> Basic*12%, else 3000', () => {
    expect(PayrollFormulaEngine.evaluate('IF(Basic<=25000, Basic*12%, 3000)', { BASIC: 20000 })).toBe(2400);
    expect(PayrollFormulaEngine.evaluate('IF(Basic<=25000, Basic*12%, 3000)', { BASIC: 30000 })).toBe(3000);
    // Boundary: exactly 25,000 stays in the mandatory tier (3,000 either way).
    expect(PayrollFormulaEngine.evaluate('IF(Basic<=25000, Basic*12%, 3000)', { BASIC: 25000 })).toBe(3000);
  });

  test('ESIC cap: 0.75% only up to the 21000 wage ceiling, else 0', () => {
    expect(PayrollFormulaEngine.evaluate('IF(Gross<=21000, GROSS*0.75%, 0)', { GROSS: 20000 })).toBe(150);
    expect(PayrollFormulaEngine.evaluate('IF(Gross<=21000, GROSS*0.75%, 0)', { GROSS: 25000 })).toBe(0);
  });

  test('MIN and MAX cap a value', () => {
    expect(PayrollFormulaEngine.evaluate('MIN(Basic*12%, 3000)', { BASIC: 30000 })).toBe(3000);
    expect(PayrollFormulaEngine.evaluate('MIN(Basic*12%, 3000)', { BASIC: 20000 })).toBe(2400);
    expect(PayrollFormulaEngine.evaluate('MAX(Basic*12%, 1800)', { BASIC: 10000 })).toBe(1800);
  });

  test('comparisons drive IF branches', () => {
    // A comparison only matters as IF's condition; a standalone comparison is
    // not a valid amount, so the result guard rejects it (finite number only).
    expect(PayrollFormulaEngine.evaluate('IF(BASIC>25000, 3000, Basic*12%)', { BASIC: 30000 })).toBe(3000);
    expect(PayrollFormulaEngine.evaluate('IF(BASIC>=25000, 3000, Basic*12%)', { BASIC: 25000 })).toBe(3000);
    expect(PayrollFormulaEngine.evaluate('IF(BASIC<>25000, 3000, 0)', { BASIC: 30000 })).toBe(3000);
    expect(PayrollFormulaEngine.evaluate('IF(BASIC=25000, 3000, 0)', { BASIC: 25000 })).toBe(3000);
    expect(() => PayrollFormulaEngine.evaluate('BASIC>=25000', { BASIC: 25000 })).toThrow(/finite number/);
  });

  test('built-ins are not reported as component dependencies', () => {
    expect(PayrollFormulaEngine.dependencies('IF(Basic<=25000, Basic*12%, 3000)')).toEqual(['BASIC']);
    expect(PayrollFormulaEngine.dependencies('MIN(Gross*0.75%, 500)')).toEqual(['GROSS']);
    expect(PayrollFormulaEngine.dependencies('CTC*50%')).toEqual([]);
  });

  test('IF / MIN / MAX misuse is rejected cleanly', () => {
    expect(() => PayrollFormulaEngine.evaluate('IF(Basic<=25000, Basic*12%)', { BASIC: 1 })).toThrow(/IF/);
    expect(() => PayrollFormulaEngine.evaluate('MIN()', {})).toThrow(/Expected a number/);
    expect(() => PayrollFormulaEngine.evaluate('MAX', {})).toThrow(/must be followed by/);
    expect(() => PayrollFormulaEngine.evaluate('MAX(1)', {})).toThrow(/at least two/);
  });

  test('tier IF still rejects arbitrary JavaScript', () => {
    expect(() => PayrollFormulaEngine.evaluate('IF(1,process.exit(1),0)', {})).toThrow(/Invalid character|Unknown component|IF/);
  });
});
