/**
 * Statutory split engine — the SINGLE source of truth for how a CTC converts
 * into salary components under the Indian statutory rules effective 12 Sep
 * 2026 (PF wage ceiling 25,000; ESIC 4% up to the 21,000 wage ceiling).
 *
 * Design goals (task "Fix statutory salary/CTC calculation"):
 *   - Pure + deterministic: no DB access, fully unit-testable. PayrollService
 *     feeds it the configured rates/ceilings (salary_rules row) + the
 *     employee's profile flags and takes the solved split back.
 *   - Algebraic, no circular reference: the gross G is solved in closed
 *     iteration (fixed point), never by re-running the whole structure
 *     against a moving CTC.
 *   - Employer contributions live INSIDE CTC and are never deducted from
 *     net pay: they come back as MEMO rows.
 *
 * The rules (per the task, all India, effective now):
 *   CTC = Gross + Employer PF + Employer ESIC
 *   Basic = basicPct * CTC; HRA = hraPct * Basic
 *   Special Allowance = Gross - Basic - HRA - other earnings  (balancing)
 *   PF wage = min( max(Basic + DA, 50% of Gross), pfWageCap )
 *     — per-employee "PF on actual Basic" flag: PF wage = min(Basic, cap).
 *   PF: employee 12% + employer 12% of the PF wage (split rates configured).
 *   ESIC: applies when Gross <= esicWageCeiling (configured). Employee
 *     0.75% + employer 3.25% of Gross, EACH contribution rounded UP to the
 *     next whole rupee. Manual override per employee (esiOverride ON/OFF,
 *     AUTO = derive from Gross) with a conflict warning when it disagrees.
 *   ESIC contribution-period rule: periods are Apr–Sep / Oct–Mar; if Gross
 *     crossed the ceiling mid-period, ESIC continues until the period end.
 *   Net = Gross - Employee PF - Employee ESIC - PT - loans/other.
 */

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
// ESIC contributions round UP to the next whole rupee (statutory). The 1e-9
// guard keeps whole-rupee inputs exact (137.00 stays 137).
const rupeeCeil = (n) => Math.ceil(Number(n) - 1e-9);

/** Default PF split (informational MEMO breakdown of the 12% sides). */
function defaultPfSplit() {
  return { epsPct: 8.33, epfPct: 3.67, edliPct: 0.5, adminPct: 0.5, adminInsideCtc: false };
}

/** ESIC contribution periods: index 0 = Apr–Sep, index 1 = Oct–Mar. */
function esicPeriodIndex(month) {
  return Number(month) >= 4 && Number(month) <= 9 ? 0 : 1;
}

/**
 * Solve the CTC split.
 *
 * @param {object} p
 * @param {number} p.ctc            the period CTC to decompose (monthly).
 * @param {number} [p.basicPct]     e.g. 50
 * @param {number} [p.hraPct]       e.g. 30 (of Basic)
 * @param {number} [p.otherEarnings] already-known non-Basic/HRA earnings
 *                                   (DA, CBA, …) that must fit in Gross.
 * @param {number} [p.pfPct]        12 (employee side; employer side equals it)
 * @param {number} [p.pfWageCap]    25000
 * @param {number} [p.esicWageCeiling] 21000
 * @param {number} [p.esicEmployeePct] 0.75
 * @param {number} [p.esicEmployerPct] 3.25
 * @param {string} [p.esiOverride]  'AUTO' | 'ON' | 'OFF'
 * @param {boolean} [p.pfOnActualBasic]  PF wage = min(Basic, cap), no floor.
 * @param {number} [p.ctcTolerance] reconcile CTC within this many rupees.
 * @returns solved split, or { valid:false, reason, ... } — callers surface
 *   `reason` (CTC_RECONCILE / NEGATIVE_BALANCE) as the 400 message.
 */
function solveCtcSplit(p) {
  const ctc = round2(p.ctc);
  const basicPct = Number(p.basicPct ?? 50);
  const hraPct = Number(p.hraPct ?? 30);
  const otherEarnings = round2(p.otherEarnings || 0);
  const pfPct = Number(p.pfPct ?? 12);
  const pfWageCap = Number(p.pfWageCap ?? 25000);
  const ceiling = Number(p.esicWageCeiling ?? 21000);
  const esiEmpPct = Number(p.esicEmployeePct ?? 0.75);
  const esiEmrPct = Number(p.esicEmployerPct ?? 3.25);
  const override = String(p.esiOverride || 'AUTO').toUpperCase();

  const basic = round2((ctc * basicPct) / 100);
  const hra = round2((basic * hraPct) / 100);

  const pfWageOf = (gross) => {
    if (p.pfOnActualBasic) return Math.min(basic, pfWageCap);
    return Math.min(Math.max(basic, gross / 2), pfWageCap);
  };
  const empPfOf = (gross) => round2((pfWageOf(gross) * pfPct) / 100);

  // Fixed-point iteration for G = ctc - empPF(G) [- emrESI(G)] under each
  // ESIC branch. The map is a contraction (factor <= 1/1.0325), so this
  // converges in a handful of steps; 60 iterations is a safety bound.
  const fixedPoint = (fn) => {
    let g = ctc;
    for (let i = 0; i < 60; i += 1) {
      const next = fn(g);
      if (Math.abs(next - g) < 0.005) { g = next; break; }
      g = next;
    }
    return g;
  };

  // Branch 1: ESIC applies. Employer ESIC is INSIDE CTC (ceiling-rounded);
  // employee ESIC is NOT (it is a deduction from net pay).
  const gWithEsi = round2(fixedPoint((g) => ctc - empPfOf(g) - rupeeCeil((g * esiEmrPct) / 100)));
  // Manual override or the derived Gross-vs-ceiling test decides the branch.
  const esiDerived = gWithEsi <= ceiling;
  let esicApplies;
  let esiOverrideConflict = false;
  if (override === 'ON') esicApplies = true;
  else if (override === 'OFF') esicApplies = false;
  else esicApplies = esiDerived;
  if (override !== 'AUTO') esiOverrideConflict = esicApplies !== esiDerived;

  let gross;
  let pfWage;
  if (esicApplies) {
    gross = gWithEsi;
  } else {
    gross = round2(fixedPoint((g) => ctc - empPfOf(g)));
  }
  pfWage = round2(pfWageOf(gross));
  const empPF = round2((pfWage * pfPct) / 100);
  const emrPF = empPF; // employer side equals the employee side (12/12).

  const empESI = esicApplies ? rupeeCeil((gross * esiEmpPct) / 100) : 0;
  const emrESI = esicApplies ? rupeeCeil((gross * esiEmrPct) / 100) : 0;

  // Balancing figure. Negative means the CTC cannot absorb the components —
  // report it, don't clamp silently.
  const special = round2(gross - basic - hra - otherEarnings);

  // CTC reconcile: gross + employer contributions must rebuild the CTC.
  const ctcReconcile = round2(ctc - (gross + emrPF + emrESI));
  const tolerance = Number(p.ctcTolerance ?? 2);
  if (Math.abs(ctcReconcile) > tolerance) {
    return {
      valid: false,
      reason: 'CTC_RECONCILE',
      message: `CTC does not reconcile: Gross + Employer PF + Employer ESIC = ${round2(gross + emrPF + emrESI)}, expected ${ctc} (diff ${ctcReconcile}).`,
      ctc, basic, hra, gross, pfWage, empPF, emrPF, empESI, emrESI, esicApplies, ctcReconcile,
    };
  }
  if (special < 0) {
    return {
      valid: false,
      reason: 'NEGATIVE_BALANCE',
      message: `Special Allowance would be negative (${special}): other earnings do not fit inside Gross.`,
      ctc, basic, hra, gross, special, pfWage, empPF, emrPF, empESI, emrESI, esicApplies,
    };
  }

  return {
    valid: true,
    ctc,
    basic,
    hra,
    gross,
    special,
    pfWage,
    empPF,
    emrPF,
    empESI,
    emrESI,
    esicApplies,
    esiDerived,
    esiOverrideConflict,
    ctcReconcile,
    employerContributions: [
      { name: 'Provident Fund (Employer)', code: 'PF_ER', type: 'MEMO', amount: emrPF },
      { name: 'ESI (Employer)', code: 'ESI_ER', type: 'MEMO', amount: emrESI },
    ],
  };
}

/**
 * ESIC eligibility with the contribution-period carry-over rule.
 *
 * @param {object} p
 * @param {number} p.month                pay-period month (1-12)
 * @param {number} p.fullMonthGross       un-prorated monthly Gross
 * @param {number} p.ceiling              esicWageCeiling
 * @param {string} p.override             'AUTO' | 'ON' | 'OFF'
 * @param {boolean} [p.enrolledThisPeriod] true when the employee's ESIC was
 *   in force earlier in this contribution period (Gross crossed the ceiling
 *   mid-period) — ESIC continues until the period end.
 * @returns {{ esicApplies: boolean, reason: string, conflict: boolean }}
 */
function esicEligible(p) {
  const month = Number(p.month);
  const ceiling = Number(p.ceiling ?? 21000);
  const fullGross = Number(p.fullMonthGross || 0);
  const override = String(p.override || 'AUTO').toUpperCase();
  const periodIdx = esicPeriodIndex(month);
  const periodStart = periodIdx === 0 ? 4 : 10;

  // Derive from the full-month Gross: below the ceiling -> applies. The
  // carry-over flag keeps it applying mid-period after a raise crossed the
  // ceiling, until the contribution period (Apr–Sep / Oct–Mar) ends.
  const derived = fullGross <= ceiling || Boolean(p.enrolledThisPeriod && month !== periodStart);
  let applies = derived;
  if (override === 'ON') applies = true;
  else if (override === 'OFF') applies = false;
  return { esicApplies: applies, reason: derived ? (fullGross <= ceiling ? 'GROSS_UNDER_CEILING' : 'PERIOD_CARRY_OVER') : 'GROSS_OVER_CEILING', conflict: override !== 'AUTO' && applies !== derived };
}

module.exports = { solveCtcSplit, esicEligible, esicPeriodIndex, defaultPfSplit, round2, rupeeCeil };
