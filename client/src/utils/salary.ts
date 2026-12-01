// Client mirror of the server's statutory split engine
// (server/src/services/statutory-split.js + payroll.service.js ->
// standardSalarySplit). Used for the live preview on the HR Salary tab /
// Configuration so the numbers update as rules are typed without a round-trip.
//
// Keep in sync with the server: the algebra is
//   CTC = Gross + Employer PF + Employer ESIC
//   Basic = basicPct*CTC; HRA = hraPct*Basic
//   PF wage = min(max(Basic, 50% of Gross), pfWageCap); PF = 12% both sides
//   ESIC (if Gross <= ceiling) = 0.75% emp + 3.25% emr of Gross, each ceiled
//   Special Allowance = Gross - Basic - HRA (balancing figure)
// Employer contributions stay INSIDE CTC and are reference-only (MEMO).

import type { SalaryRules, SalarySplitPreview } from '../services/payroll.service';

const round2 = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;
const rupeeCeil = (n: number): number => Math.ceil(Number(n) - 1e-9);

export function previewSalarySplitLocal(
  ctc: number,
  rules: SalaryRules,
  extra: { pfOnActualBasic?: boolean } = {},
): SalarySplitPreview {
  const ctcNum = Number(ctc) || 0;
  const basicPct = Number(rules.basicPct) || 0;
  const hraPct = Number(rules.hraPctOfBasic) || 0;
  const pfPct = Number(rules.pfPct) || 0;
  const pfWageCap = Number((rules as { pfWageCap?: number }).pfWageCap || 25000);
  const ceiling = Number(rules.esicWageCeiling) || 21000;
  const esiEmpPct = Number(rules.esicEmployeePct) || 0;
  const esiEmrPct = Number(rules.esicEmployerPct) || 0;

  const basic = round2((ctcNum * basicPct) / 100);
  const hra = round2((basic * hraPct) / 100);

  const pfWageOf = (gross: number) =>
    extra.pfOnActualBasic ? Math.min(basic, pfWageCap) : Math.min(Math.max(basic, gross / 2), pfWageCap);
  const empPfOf = (gross: number) => round2((pfWageOf(gross) * pfPct) / 100);
  const fixedPoint = (fn: (g: number) => number) => {
    let g = ctcNum;
    for (let i = 0; i < 60; i += 1) {
      const next = fn(g);
      if (Math.abs(next - g) < 0.005) { g = next; break; }
      g = next;
    }
    return g;
  };

  const gWithEsi = round2(fixedPoint((g) => ctcNum - empPfOf(g) - rupeeCeil((g * esiEmrPct) / 100)));
  let gross: number;
  let esicApplies: boolean;
  if (gWithEsi <= ceiling) {
    esicApplies = true;
    gross = gWithEsi;
  } else {
    esicApplies = false;
    gross = round2(fixedPoint((g) => ctcNum - empPfOf(g)));
  }

  const pfWage = round2(pfWageOf(gross));
  const empPF = round2((pfWage * pfPct) / 100);
  const emrPF = empPF;
  const empESI = esicApplies ? rupeeCeil((gross * esiEmpPct) / 100) : 0;
  const emrESI = esicApplies ? rupeeCeil((gross * esiEmrPct) / 100) : 0;
  const special = round2(gross - basic - hra);
  const pt = Number((rules as { professionTax?: number }).professionTax || 0);

  const earnings = [
    { name: 'Basic Salary', code: 'BASIC', type: 'EARNING' as const, amount: basic },
    { name: 'House Rent Allowance', code: 'HRA', type: 'EARNING' as const, amount: hra },
    { name: 'Special Allowance', code: 'SPL', type: 'EARNING' as const, amount: special },
  ];
  const deductions = [
    { name: 'Provident Fund (Employee)', code: 'PF', type: 'DEDUCTION' as const, amount: empPF },
    { name: 'ESI (Employee)', code: 'ESI_EMP', type: 'DEDUCTION' as const, amount: empESI },
    { name: 'Profession Tax', code: 'PT', type: 'DEDUCTION' as const, amount: pt },
  ];
  const employerContributions = [
    { name: 'Provident Fund (Employer)', code: 'PF_ER', type: 'MEMO' as const, amount: emrPF },
    { name: 'ESI (Employer)', code: 'ESI_ER', type: 'MEMO' as const, amount: emrESI },
  ];

  const grossEarnings = round2(earnings.reduce((s, c) => s + c.amount, 0));
  const totalDeductions = round2(deductions.reduce((s, c) => s + c.amount, 0));

  return {
    ctc: ctcNum,
    earnings,
    deductions,
    employerContributions,
    grossEarnings,
    totalDeductions,
    netPay: round2(grossEarnings - totalDeductions),
    // Extra fields the preview shows (Gross, PF wage, ESIC on/off) so HR can
    // sanity-check the statutory result without opening the Salary tab.
    gross,
    pfWage,
    esicApplies,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as SalarySplitPreview & Record<string, unknown> & any;
}
