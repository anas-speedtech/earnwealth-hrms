const { solveCtcSplit, esicEligible, esicPeriodIndex } = require('../src/services/statutory-split');

// The statutory engine's default rates/ceilings (12 Sep 2026).
const DEF = {
  basicPct: 50,
  hraPct: 30,
  pfPct: 12,
  pfWageCap: 25000,
  esicWageCeiling: 21000,
  esicEmployeePct: 0.75,
  esicEmployerPct: 3.25,
};

describe('statutory split engine (single source of truth)', () => {
  test('A) CTC 55000 -> high earner, PF capped, no ESIC', () => {
    const r = solveCtcSplit({ ctc: 55000, ...DEF });
    expect(r.valid).toBe(true);
    expect(r.basic).toBe(27500);
    expect(r.hra).toBe(8250);
    expect(r.special).toBe(16250);
    expect(r.gross).toBe(52000);
    expect(r.pfWage).toBe(25000); // capped
    expect(r.empPF).toBe(3000);
    expect(r.emrPF).toBe(3000);
    expect(r.empESI).toBe(0);
    expect(r.emrESI).toBe(0);
    expect(r.esicApplies).toBe(false);
    // CTC reconciles: Gross + Employer PF + Employer ESIC
    expect(r.ctc - (r.gross + r.emrPF + r.emrESI)).toBe(0);
  });

  test('B) CTC 20000 -> ESIC applies, each contribution ceiled to whole rupee', () => {
    const r = solveCtcSplit({ ctc: 20000, ...DEF });
    expect(r.valid).toBe(true);
    expect(r.basic).toBe(10000);
    expect(r.hra).toBe(3000);
    expect(r.special).toBe(5208);
    expect(r.gross).toBe(18208);
    expect(r.empPF).toBe(1200);
    expect(r.emrPF).toBe(1200);
    expect(r.empESI).toBe(137); // ceil(18208*0.0075)=ceil(136.56)
    expect(r.emrESI).toBe(592); // ceil(18208*0.0325)=ceil(591.76)
    expect(r.esicApplies).toBe(true);
    // Gross + Employer PF + Employer ESIC = CTC
    expect(r.gross + r.emrPF + r.emrESI).toBe(20000);
  });

  test('C) ESIC switches off as Gross crosses the 21000 ceiling', () => {
    const on = solveCtcSplit({ ctc: 22000, ...DEF });
    const off1 = solveCtcSplit({ ctc: 24000, ...DEF });
    const off2 = solveCtcSplit({ ctc: 26000, ...DEF });
    expect(on.esicApplies).toBe(true);
    expect(on.empESI).toBeGreaterThan(0);
    expect(off1.esicApplies).toBe(false);
    expect(off1.empESI).toBe(0);
    expect(off2.esicApplies).toBe(false);
    expect(off2.empESI).toBe(0);
  });

  test('D) Basic below 50% of Gross -> PF wage uses the 50%-of-Gross floor', () => {
    // basicPct 40 so Basic (8000) is under 50% of Gross; the floor kicks in.
    const r = solveCtcSplit({ ctc: 20000, ...DEF, basicPct: 40 });
    expect(r.valid).toBe(true);
    expect(r.pfWage).toBeGreaterThan(r.basic); // floor raised it above Basic
    expect(r.pfWage).toBe(Math.round(r.pfWage * 100) / 100);
    expect(r.pfWage).toBeLessThanOrEqual(25000);
  });

  test('PF on actual Basic flag drops the 50%-of-Gross floor', () => {
    const statutory = solveCtcSplit({ ctc: 20000, ...DEF, basicPct: 40 });
    const actual = solveCtcSplit({ ctc: 20000, ...DEF, basicPct: 40, pfOnActualBasic: true });
    expect(actual.pfWage).toBe(actual.basic); // = min(Basic, cap)
    expect(statutory.pfWage).toBeGreaterThan(actual.pfWage);
  });

  test('ESIC manual override conflicts with the derived eligibility', () => {
    // High CTC -> derived says no ESIC, but ON forces it.
    const forced = solveCtcSplit({ ctc: 55000, ...DEF, esiOverride: 'ON' });
    expect(forced.esicApplies).toBe(true);
    expect(forced.esiOverrideConflict).toBe(true);
    // OFF on a low CTC conflicts the other way.
    const suppressed = solveCtcSplit({ ctc: 20000, ...DEF, esiOverride: 'OFF' });
    expect(suppressed.esicApplies).toBe(false);
    expect(suppressed.esiOverrideConflict).toBe(true);
  });

  test('ESIC eligibility is tested on the full-month Gross, with carry-over', () => {
    expect(esicPeriodIndex(4)).toBe(0);
    expect(esicPeriodIndex(9)).toBe(0);
    expect(esicPeriodIndex(10)).toBe(1);
    expect(esicPeriodIndex(3)).toBe(1);

    const under = esicEligible({ month: 5, fullMonthGross: 20000, ceiling: 21000, override: 'AUTO' });
    expect(under.esicApplies).toBe(true);
    expect(under.reason).toBe('GROSS_UNDER_CEILING');

    const over = esicEligible({ month: 5, fullMonthGross: 25000, ceiling: 21000, override: 'AUTO' });
    expect(over.esicApplies).toBe(false);
    expect(over.reason).toBe('GROSS_OVER_CEILING');

    // Mid-period raise crossed the ceiling: carry-over keeps ESIC until period end.
    const carry = esicEligible({ month: 6, fullMonthGross: 25000, ceiling: 21000, override: 'AUTO', enrolledThisPeriod: true });
    expect(carry.esicApplies).toBe(true);
    expect(carry.reason).toBe('PERIOD_CARRY_OVER');
  });

  test('rounding is exact at whole-rupee inputs (no float creep)', () => {
    const r = solveCtcSplit({ ctc: 20000, ...DEF });
    // Whole-rupee ESIC values stay whole after rupeeCeil.
    expect(r.empESI % 1).toBe(0);
    expect(r.emrESI % 1).toBe(0);
  });
});
