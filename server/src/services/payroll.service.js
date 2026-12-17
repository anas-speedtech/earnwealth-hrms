const { PrismaClient } = require('@prisma/client');
const { AppError, AppErrorCodes } = require('../errors/AppError');
const { PayrollErrorCodes } = require('../errors/PayrollErrorCodes');
const { Role } = require('../types/index');
const { moduleLogger } = require('../utils/logger');
const logger = moduleLogger('services.payroll.service');
const { generatePayslipPDF, getPayslipFilename } = require('../utils/pdfPayslip');
const { PayrollFormulaEngine } = require('./formula-engine');
const { solveCtcSplit, esicEligible } = require('./statutory-split');
const { ProfessionalTaxService } = require('./professional-tax.service');
const { AttendanceService } = require('./attendance.service');
const { NotificationService } = require('./notification.service');
const { comparePassword } = require('../utils/password');
const { env } = require('../config/env');

let prisma;

function getPrisma() {
  if (!prisma) {
    const { PrismaClient } = require('@prisma/client');
    prisma = new PrismaClient();
  }
  return prisma;
}

// The live production database is hand-managed, so the salary-consolidation
// objects (salary_payheads.formula, employee_payroll_profiles.esicNumber and
// the employee_documents table) may be missing there even though the schema
// and the Prisma client know about them — which would 500 every payhead /
// document call ("Something went wrong."). Ensure them idempotently, the
// same ensure-table pattern used for salary_rules, payout_details and
// role_access. Runs at most once per process.
let payrollSchemaReady = null;

function ensurePayrollSchema() {
  if (payrollSchemaReady) return payrollSchemaReady;
  payrollSchemaReady = (async () => {
    const prismaClient = getPrisma();
    const columnExists = async (table, column) => {
      const rows = await prismaClient.$queryRawUnsafe(
        `SELECT COUNT(*) AS c FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = LOWER(?) AND LOWER(COLUMN_NAME) = LOWER(?)`,
        table, column
      );
      return Number(rows[0] && (rows[0].c !== undefined ? rows[0].c : rows[0]['COUNT(*)'])) > 0;
    };
    if (!(await columnExists('salary_payheads', 'formula'))) {
      await prismaClient.$executeRawUnsafe('ALTER TABLE salary_payheads ADD COLUMN formula TEXT NULL');
      logger.warn('Ensured missing salary_payheads.formula column');
    }
    if (!(await columnExists('salary_payheads', 'showOnTeamSalary'))) {
      await prismaClient.$executeRawUnsafe('ALTER TABLE salary_payheads ADD COLUMN showOnTeamSalary TINYINT(1) NOT NULL DEFAULT 1');
      logger.warn('Ensured missing salary_payheads.showOnTeamSalary column');
    }
    if (!(await columnExists('salary_payheads', 'isDeleted'))) {
      await prismaClient.$executeRawUnsafe('ALTER TABLE salary_payheads ADD COLUMN isDeleted TINYINT(1) NOT NULL DEFAULT 0');
      logger.warn('Ensured missing salary_payheads.isDeleted column');
    }
    if (!(await columnExists('salary_payheads', 'deletedAt'))) {
      await prismaClient.$executeRawUnsafe('ALTER TABLE salary_payheads ADD COLUMN deletedAt DATETIME(3) NULL');
      logger.warn('Ensured missing salary_payheads.deletedAt column');
    }
    if (!(await columnExists('salary_structures', 'isFrozen'))) {
      await prismaClient.$executeRawUnsafe('ALTER TABLE salary_structures ADD COLUMN isFrozen TINYINT(1) NOT NULL DEFAULT 0');
      logger.warn('Ensured missing salary_structures.isFrozen column');
    }
    if (!(await columnExists('salary_structures', 'frozenAt'))) {
      await prismaClient.$executeRawUnsafe('ALTER TABLE salary_structures ADD COLUMN frozenAt DATETIME(3) NULL');
      logger.warn('Ensured missing salary_structures.frozenAt column');
    }
    if (!(await columnExists('salary_structures', 'frozenBy'))) {
      await prismaClient.$executeRawUnsafe('ALTER TABLE salary_structures ADD COLUMN frozenBy INT(11) NULL');
      logger.warn('Ensured missing salary_structures.frozenBy column');
    }
    if (!(await columnExists('employee_payroll_profiles', 'esicNumber'))) {
      await prismaClient.$executeRawUnsafe('ALTER TABLE employee_payroll_profiles ADD COLUMN esicNumber VARCHAR(30) NULL');
      logger.warn('Ensured missing employee_payroll_profiles.esicNumber column');
    }
    await prismaClient.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS employee_documents (
        id INT(11) NOT NULL AUTO_INCREMENT,
        employeeId INT(11) NOT NULL,
        kind VARCHAR(30) NOT NULL,
        fileName VARCHAR(255) DEFAULT NULL,
        mimeType VARCHAR(40) DEFAULT NULL,
        data LONGBLOB NOT NULL,
        uploadedBy INT(11) DEFAULT NULL,
        createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_emp_doc (employeeId, kind)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  })().catch((err) => {
    payrollSchemaReady = null; // allow a retry on the next call
    throw err;
  });
  return payrollSchemaReady;
}

const PAGE_SIZE = 20;

// Default standard salary split (statutory CTC v3), matching the organisation's
// salary register under the 12 Sep 2026 PF amendment:
//   Basic = 50% of CTC; HRA = 30% of Basic
//   PF wage = min(max(Basic, 50% of Gross), pfWageCap 25,000); 12% both sides
//   ESIC = 4% of Gross (3.25% employer / 0.75% employee) up to the 21,000
//     wage ceiling, each contribution rounded up to the whole rupee
//   CTC = Gross + Employer PF + Employer ESIC; Special = balancing figure.
// Stored in a single-row `salary_rules` table so HR can reconfigure the
// split from the Payroll page without touching code.
const DEFAULT_SALARY_RULES = {
  basicPct: 50,
  hraPctOfBasic: 30,
  pfPct: 12,
  pfCap: 25000,
  pfWageCap: 25000,
  esicEmployerPct: 3.25,
  esicEmployeePct: 0.75,
  esicWageCeiling: 21000,
  professionTax: 200,
  workingDaysMonth: 31,
  notes:
    'PF: 12% of the PF wage = min(max(Basic, 50% of Gross), 25,000); employer PF equals employee PF (12/12) and sits inside CTC, never deducted from net pay.\n' +
    'ESIC: 4% of Gross (0.75% employee & 3.25% employer) up to the 21,000 wage ceiling; each contribution rounded up to the whole rupee; continues to the end of a contribution period (Apr–Sep / Oct–Mar) if Gross crosses the ceiling mid-period.\n' +
    'Employer PF and employer ESIC are reference contributions shown on the payslip, not deducted from net pay.',
};

function readSalaryRulesRow(row) {
  const d = DEFAULT_SALARY_RULES;
  if (!row) return { ...d };
  // Sub-configuration blob: PF split (EPS/EPF/EDLI/admin, reference only)
  // and ESIC contribution periods. Parse leniently; fall back to defaults so
  // a partially-populated row still behaves.
  let configuration = {};
  try { configuration = row.configurationJson ? JSON.parse(row.configurationJson) : {}; } catch { configuration = {}; }
  const pf = configuration.pf || {};
  const esic = configuration.esic || {};
  const pt = configuration.pt || {};
  return {
    basicPct: Number(row.basicPct) || 0,
    hraPctOfBasic: Number(row.hraPctOfBasic) || 0,
    pfPct: Number(row.pfPct) || 0,
    pfCap: Number(row.pfCap) || 0,
    pfWageCap: Number(row.pfWageCap) || d.pfWageCap,
    esicEmployerPct: Number(row.esicEmployerPct) || 0,
    esicEmployeePct: Number(row.esicEmployeePct) || 0,
    esicWageCeiling: Number(row.esicWageCeiling) || d.esicWageCeiling,
    professionTax: Number(row.professionTax) || 0,
    workingDaysMonth: Number(row.workingDaysMonth) || 31,
    notes: row.notes || d.notes,
    // Simplify-PT: the company-level default work state used for PT when an
    // employee has no per-employee override. Editable under
    // Configuration → Calculation (Configuration JSON blob), default MH
    // (Maharashtra — the company's registered state).
    ptDefaultState: String(pt.defaultStateCode || 'MH').toUpperCase() || 'MH',
    // Parsed sub-config (defaults filled in) — the PF split + ESIC periods
    // are reference/derived; the engine reads ceilings from the top-level
    // fields above.
    configuration: {
      pf: { epsPct: 8.33, epfPct: 3.67, edliPct: 0.5, adminPct: 0.5, adminInsideCtc: false, ...pf },
      esic: { periods: [{ from: 4, to: 9 }, { from: 10, to: 3 }], carryOverPeriodEnd: true, ...esic },
      pt: { defaultStateCode: pt.defaultStateCode || 'MH' },
    },
  };
}

/**
 * Shared resolution for the Salary-tab "Calculate" and the config-level
 * preview: the statutory engine owns Basic/HRA/Special/Gross/PF/ESIC; only
 * CUSTOM earning payheads (DA, CBA, …) keep their configured amounts or
 * formulas, and non-statutory deduction payheads (TDS, …) keep their
 * fixed amounts. Custom-earning formulas may reference BASIC, HRA, GROSS,
 * PF, ESI and sibling custom components; the set is resolved in
 * dependency order against the engine's values, iterating a few times so
 * a formula like "GROSS*5%" settles on the true Gross.
 *
 * @returns {valid:false, ...} on failure (caller throws 400 with the message)
 *          or { computed, customEarnings, warnings, esicApplies }
 */
function resolveComponentSet({ ctc, rules, structureComponents, esiOverride = 'AUTO', pfOnActualBasic = false }) {
  const round = (n) => Math.round(n * 100) / 100;
  const included = structureComponents.filter((c) => c.included);
  const isBalancing = (code, name) =>
    ['SPL', 'SA'].includes(String(code || '').toUpperCase()) || /special allowance/i.test(name || '');
  const customs = included.filter((c) =>
    c.type === 'EARNING' &&
    !['BASIC', 'HRA'].includes(String(c.payheadCode || '').toUpperCase()) &&
    !isBalancing(c.payheadCode, c.name));

  let solved = null;
  let customResolved = null;
  let customTotal = 0;
  for (let pass = 0; pass < 4; pass += 1) {
    solved = solveCtcSplit({
      ctc,
      basicPct: Number(rules.basicPct) || 0,
      hraPct: Number(rules.hraPctOfBasic) || 0,
      otherEarnings: customTotal,
      pfPct: Number(rules.pfPct) || 0,
      pfWageCap: Number(rules.pfWageCap) || 25000,
      esicWageCeiling: Number(rules.esicWageCeiling) || 21000,
      esicEmployeePct: Number(rules.esicEmployeePct) || 0,
      esicEmployerPct: Number(rules.esicEmployerPct) || 0,
      esiOverride,
      pfOnActualBasic,
    });
    if (!solved.valid) {
      return {
        valid: false,
        reason: solved.reason,
        message: solved.reason === 'CTC_RECONCILE'
          ? `${solved.message} Check the salary split configuration under Configuration → Calculation.`
          : solved.message,
      };
    }
    // Custom earnings against the engine's values (a formula that needs
    // GROSS/PF/ESI gets the current pass's solved numbers; the loop below
    // converges the totals within a couple of passes).
    const values = {
      CTC: ctc,
      MONTHLY_CTC: ctc,
      ANNUAL_CTC: ctc * 12,
      GROSS: solved.gross,
      BASIC: solved.basic,
      HRA: solved.hra,
      PF: solved.empPF,
      ESI: solved.empESI,
      ESI_ER: solved.emrESI,
      PF_ER: solved.emrPF,
    };
    const pending = new Map(customs.map((c) => [c.name, c]));
    const resolved = [];
    for (;;) {
      let progressed = false;
      for (const c of [...pending.values()]) {
        let amount;
        if (c.calculationType === 'FORMULA' && c.formula) {
          const missing = PayrollFormulaEngine.dependencies(c.formula).filter((dep) => !(dep in values));
          if (missing.length) continue;
          amount = PayrollFormulaEngine.evaluate(c.formula, values);
        } else {
          amount = Number(c.amount) || 0;
        }
        amount = round(amount);
        if (amount < 0) {
          return { valid: false, reason: 'NEGATIVE_COMPONENT', message: `Component "${c.name}" computed a negative amount.` };
        }
        values[PayrollFormulaEngine.identifierFor(c.name)] = amount;
        const cu = String(c.payheadCode || '').toUpperCase();
        if (cu && !(cu in values)) values[cu] = amount;
        resolved.push({ code: c.payheadCode, name: c.name, type: c.type, formula: c.formula, monthly: amount, annual: round(amount * 12), displayOnPayslip: c.displayOnPayslip });
        pending.delete(c.name);
        progressed = true;
      }
      if (pending.size === 0) break;
      if (!progressed) {
        return {
          valid: false,
          reason: 'DEPENDENCY',
          message: `Unable to resolve custom salary component dependencies. Blocked by: ${[...pending.values()].map((c) => `"${c.name}"`).join(', ')}. Check the formulas under Calculation.`,
        };
      }
    }
    const newTotal = round(resolved.reduce((sum, c) => sum + c.monthly, 0));
    customResolved = resolved;
    if (Math.abs(newTotal - customTotal) < 0.005) break;
    customTotal = newTotal;
  }

  const { basic, hra, gross, special, empPF, emrPF, empESI, emrESI, esicApplies, esiOverrideConflict } = solved;
  const warnings = [];
  if (esiOverrideConflict) {
    warnings.push(`ESIC override conflict: the manual setting disagrees with the derived Gross-based eligibility; ${esicApplies ? 'ESIC is being applied' : 'ESIC is being skipped'}.`);
  }

  const computed = [];
  computed.push({ code: 'BASIC', name: 'Basic Salary', type: 'EARNING', formula: null, monthly: basic, annual: round(basic * 12), displayOnPayslip: true });
  computed.push({ code: 'HRA', name: 'House Rent Allowance', type: 'EARNING', formula: null, monthly: hra, annual: round(hra * 12), displayOnPayslip: true });
  for (const c of customResolved) computed.push(c);
  if (special > 0) {
    const sa = structureComponents.find((c) => c.type === 'EARNING' && isBalancing(c.payheadCode, c.name));
    computed.push({ code: sa?.payheadCode || 'SPL', name: sa?.name || 'Special Allowance', type: 'EARNING', formula: null, monthly: special, annual: round(special * 12), displayOnPayslip: true });
  }
  if (empPF > 0) computed.push({ code: 'PF', name: 'Provident Fund (Employee)', type: 'DEDUCTION', formula: null, monthly: empPF, annual: round(empPF * 12), displayOnPayslip: true });
  if (empESI > 0) computed.push({ code: 'ESI_EMP', name: 'ESI (Employee)', type: 'DEDUCTION', formula: null, monthly: empESI, annual: round(empESI * 12), displayOnPayslip: true });
  const ptRow = structureComponents.find((c) => String(c.payheadCode || '').toUpperCase() === 'PT');
  const tdsRow = structureComponents.find((c) => String(c.payheadCode || '').toUpperCase() === 'TDS');
  if (ptRow?.included) computed.push({ code: 'PT', name: ptRow.name, type: 'DEDUCTION', formula: null, monthly: round(Number(ptRow.amount) || 0), annual: round((Number(ptRow.amount) || 0) * 12), displayOnPayslip: ptRow.displayOnPayslip });
  if (tdsRow?.included) computed.push({ code: 'TDS', name: tdsRow.name, type: 'DEDUCTION', formula: null, monthly: round(Number(tdsRow.amount) || 0), annual: round((Number(tdsRow.amount) || 0) * 12), displayOnPayslip: tdsRow.displayOnPayslip });
  if (emrPF > 0) computed.push({ code: 'PF_ER', name: 'Provident Fund (Employer)', type: 'MEMO', formula: null, monthly: emrPF, annual: round(emrPF * 12), displayOnPayslip: true });
  if (emrESI > 0) computed.push({ code: 'ESI_ER', name: 'ESI (Employer)', type: 'MEMO', formula: null, monthly: emrESI, annual: round(emrESI * 12), displayOnPayslip: true });

  return { valid: true, computed, warnings, esicApplies, pfWage: solved.pfWage, gross };
}

// Pure split preview, driven by the statutory split engine
// (statutory-split.js) so the HR form preview matches exactly what the
// payroll run computes. The client mirrors this in
// client/src/utils/salary.ts — keep the two in sync.
// Employer contributions are INSIDE CTC and reference-only (MEMO rows):
// shown on the payslip, never deducted from net pay.
function standardSalarySplit(ctc, rules, extra = {}) {
  const ctcNum = Number(ctc) || 0;
  const round = (n) => Math.round(n * 100) / 100;
  const solved = solveCtcSplit({
    ctc: ctcNum,
    basicPct: Number(rules.basicPct) || 0,
    hraPct: Number(rules.hraPctOfBasic) || 0,
    pfPct: Number(rules.pfPct) || 0,
    pfWageCap: Number(rules.pfWageCap) || 25000,
    esicWageCeiling: Number(rules.esicWageCeiling) || 21000,
    esicEmployeePct: Number(rules.esicEmployeePct) || 0,
    esicEmployerPct: Number(rules.esicEmployerPct) || 0,
    pfOnActualBasic: Boolean(extra.pfOnActualBasic),
    esiOverride: extra.esiOverride,
    // The flat professionTax rule is a preview estimate only; the payroll run
    // prices PT with the state/category slab engine.
  });
  const pt = Number(rules.professionTax) || 0;
  const grossEarnings = round(solved.basic + solved.hra + solved.special);
  const totalDeductions = round(solved.empPF + solved.empESI + pt);
  return {
    ctc: ctcNum,
    gross: solved.gross,
    pfWage: solved.pfWage,
    esicApplies: solved.esicApplies,
    earnings: [
      { name: 'Basic Salary', code: 'BASIC', type: 'EARNING', amount: solved.basic },
      { name: 'House Rent Allowance', code: 'HRA', type: 'EARNING', amount: solved.hra },
      { name: 'Special Allowance', code: 'SPL', type: 'EARNING', amount: solved.special },
    ],
    deductions: [
      { name: 'Provident Fund (Employee)', code: 'PF', type: 'DEDUCTION', amount: solved.empPF },
      { name: 'ESI (Employee)', code: 'ESI_EMP', type: 'DEDUCTION', amount: solved.empESI },
      { name: 'Profession Tax', code: 'PT', type: 'DEDUCTION', amount: pt },
    ],
    // Employer contributions are reference-only: shown on the payslip, not
    // deducted from net pay (inside CTC — matches the register's columns).
    employerContributions: [
      { name: 'Provident Fund (Employer)', code: 'PF_ER', type: 'MEMO', amount: solved.emrPF },
      { name: 'ESI (Employer)', code: 'ESI_ER', type: 'MEMO', amount: solved.emrESI },
    ],
    grossEarnings,
    totalDeductions,
    netPay: round(grossEarnings - totalDeductions),
  };
}

// Standard payhead catalog used to seed the table on first access — the
// usual Indian payroll components. Editing the catalog in the HR UI then
// customizes what every employee structure offers.
const DEFAULT_PAYHEADS = [
  { code: 'BASIC', name: 'Basic Salary', type: 'EARNING', sortOrder: 1 },
  { code: 'HRA', name: 'House Rent Allowance', type: 'EARNING', sortOrder: 2 },
  { code: 'DA', name: 'Dearness Allowance', type: 'EARNING', sortOrder: 3 },
  { code: 'LWA', name: 'Leave Travel Allowance', type: 'EARNING', sortOrder: 4 },
  { code: 'PLA', name: 'Professional Allowance', type: 'EARNING', sortOrder: 5 },
  { code: 'CBA', name: 'Conveyance Allowance', type: 'EARNING', sortOrder: 6 },
  { code: 'PF', name: 'Provident Fund', type: 'DEDUCTION', sortOrder: 20 },
  { code: 'ESI', name: 'ESI Contribution', type: 'DEDUCTION', sortOrder: 21 },
  { code: 'PT', name: 'Professional Tax', type: 'DEDUCTION', sortOrder: 22 },
  { code: 'TDS', name: 'Tax Deducted at Source', type: 'DEDUCTION', sortOrder: 23 },
];

class PayrollService {
  // ---- Role checks ----

  static canManagePayroll(reqUser) {
    return [Role.SUPER_ADMIN, Role.HR_ADMIN].includes(reqUser.role);
  }

  /**
   * Idempotently create the salary-consolidation schema objects (the
   * salary_payheads.formula column, the esicNumber column and the
   * employee_documents table) when a hand-managed production database is
   * missing them. Exposed so dependent services (employee documents) can
   * self-heal before their first Prisma call.
   */
  static ensureSchema() {
    return ensurePayrollSchema();
  }

  // ---- Salary payheads (the configurable "salary headers") ----

  static async listPayheads(reqUser, { activeOnly = false, teamSalaryOnly = false } = {}) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to manage salary payheads.', 403);
    }
    await ensurePayrollSchema();
    const prismaClient = getPrisma();
    const where = { isDeleted: false };
    if (activeOnly) where.isActive = true;
    if (teamSalaryOnly) {
      where.isActive = true;
      where.showOnTeamSalary = true;
    }
    const rows = await prismaClient.payrollPayhead.findMany({ where, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] });
    const rankOf = (r) => {
      const code = String(r.code || '').toUpperCase();
      const name = String(r.name || '');
      const type = String(r.type || '').toUpperCase();
      const isEmployer = /employer/i.test(name) || /_ER$/.test(code) || /EMPLOYER/.test(code);
      if (type === 'EARNING' && !isEmployer) {
        if (code === 'BASIC' || /^basic/i.test(name)) return 10;
        if (code === 'HRA' || /house rent/i.test(name)) return 20;
        if (code === 'DA' || /dearness/i.test(name)) return 30;
        if (['SPL', 'SA'].includes(code) || /special allowance/i.test(name)) return 90;
        return 50;
      }
      if (!isEmployer) {
        if (['PF', 'EPF', 'EPF@25K'].includes(code) || /provident fund/i.test(name)) return 110;
        if (['ESI', 'ESIC', 'ESI_EMP'].includes(code) || /esi/i.test(name)) return 120;
        if (code === 'PT' || /professional tax/i.test(name)) return 130;
        if (code === 'TDS' || /tax deducted/i.test(name)) return 140;
        return 150;
      }
      if (/provident fund|pf/i.test(name) || /PF/.test(code)) return 210;
      if (/esi/i.test(name) || /ESI/.test(code)) return 220;
      return 250;
    };
    rows.sort((a, b) => rankOf(a) - rankOf(b) || (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0) || a.id - b.id);
    return rows.map((r) => ({
      id: String(r.id),
      code: r.code,
      name: r.name,
      type: r.type,
      description: r.description || '',
      // The Calculation config formula (e.g. "CTC*50%") — empty means this
      // payhead is a fixed-amount line.
      formula: r.formula || '',
      isFixedByDefault: Boolean(r.isFixedByDefault),
      showOnTeamSalary: r.showOnTeamSalary !== false,
      sortOrder: Number(r.sortOrder) || 0,
      isActive: Boolean(r.isActive),
    }));
  }

  static async createPayhead(reqUser, data) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to manage salary payheads.', 403);
    }
    await ensurePayrollSchema();
    const code = String(data.code || '').trim().toUpperCase();
    const name = String(data.name || '').trim();
    if (!code || !name) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Payhead code and name are required.', 400);
    }
    if (!['EARNING', 'DEDUCTION'].includes(data.type)) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, "Payhead type must be 'EARNING' or 'DEDUCTION'.", 400);
    }
    const prismaClient = getPrisma();
    const dup = await prismaClient.payrollPayhead.findUnique({ where: { code } });
    if (dup && !dup.isDeleted) {
      throw new AppError(AppErrorCodes.CONFLICT, `Payhead code "${code}" already exists.`, 409);
    }
    const formulaText = data.formula ? String(data.formula).trim() : null;
    if (formulaText) {
      // Syntax check only: a payhead formula may reference sibling
      // components (BASIC, HRA, ...) that exist in context at calculate
      // time, so evaluate with a permissive context that answers 1 for any
      // identifier. Real reference/rounding validation happens in
      // calculateSalaryStructure.
      let syntaxOk = true;
      let syntaxError = '';
      try {
        PayrollFormulaEngine.evaluate(formulaText, new Proxy({}, {
          get: (_t, prop) => (typeof prop === 'string' ? 1 : undefined),
        }));
      } catch (err) {
        // "Unknown component reference" cannot happen with the permissive
        // context; anything else (bad syntax, division by zero) is a real
        // error to reject at save time.
        syntaxOk = false;
        syntaxError = err.message;
      }
      if (!syntaxOk) {
        throw new AppError(AppErrorCodes.VALIDATION_ERROR, `Invalid payhead formula: ${syntaxError}`, 400);
      }
    }
    // Sort order is optional: when the caller does not supply one, append the
    // new component after the existing list so it always shows up last.
    let sortOrder = Number(data.sortOrder);
    if (!Number.isFinite(sortOrder) || sortOrder === 0) {
      const last = await prismaClient.payrollPayhead.findFirst({
        orderBy: { sortOrder: 'desc' },
        select: { sortOrder: true },
      });
      sortOrder = Number(last && last.sortOrder) || 0;
    }
    const created = dup && dup.isDeleted
      ? await prismaClient.payrollPayhead.update({
          where: { id: dup.id },
          data: {
            name,
            type: data.type,
            description: data.description || null,
            formula: formulaText,
            isFixedByDefault: Boolean(data.isFixedByDefault),
            showOnTeamSalary: data.showOnTeamSalary !== undefined ? Boolean(data.showOnTeamSalary) : true,
            sortOrder,
            isActive: true,
            isDeleted: false,
            deletedAt: null,
          },
        })
      : await prismaClient.payrollPayhead.create({
          data: {
            code,
            name,
            type: data.type,
            description: data.description || null,
            // Calculation formula, validated above so a broken formula cannot be
            // saved into the salary calculation pipeline.
            formula: formulaText,
            isFixedByDefault: Boolean(data.isFixedByDefault),
            showOnTeamSalary: data.showOnTeamSalary !== undefined ? Boolean(data.showOnTeamSalary) : true,
            sortOrder,
          },
        });
    logger.info('Salary payhead created', { code, by: reqUser.email });
    // Configuration-level audit: a new component only affects FUTURE
    // calculations (already-run payrolls keep their frozen snapshots), but
    // the change itself is recorded with who/what/when.
    this.writeConfigAudit(prismaClient, { actorId: reqUser.id, action: 'PAYHEAD_CREATED', afterValue: created });
    return {
      id: String(created.id),
      code,
      name,
      type: data.type,
      description: data.description || '',
      formula: created.formula || '',
      showOnTeamSalary: Boolean(created.showOnTeamSalary),
    };
  }

  /**
   * Configuration-level audit row in `payroll_audit_logs` (the same table the
   * payroll lifecycle uses, with a null record id): payhead / salary-rule
   * changes are config, not a payroll record — but HR still needs the full
   * history of who changed what, so a rule like PF 12% → 15% is traceable.
   * Best-effort: an audit-write failure must not break the config action
   * itself (logs a warning instead).
   */
  static async writeConfigAudit(prismaClient, { actorId, action, beforeValue = null, afterValue = null }) {
    try {
      await prismaClient.payrollAuditLog.create({ data: {
        payrollRecordId: null,
        actorId: actorId == null ? null : Number(actorId),
        action,
        beforeValue: beforeValue ? JSON.stringify(beforeValue) : null,
        afterValue: afterValue ? JSON.stringify(afterValue) : null,
      } });
    } catch (err) {
      logger.warn('Configuration audit write failed', { action, error: err.message });
    }
  }

  static async updatePayhead(reqUser, id, data) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to manage salary payheads.', 403);
    }
    await ensurePayrollSchema();
    const prismaClient = getPrisma();
    const existing = await prismaClient.payrollPayhead.findUnique({ where: { id: Number(id) } });
    if (!existing) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Salary payhead not found.', 404);
    }
    const update = {};
    if (data.name !== undefined) update.name = String(data.name).trim();
    if (data.description !== undefined) update.description = data.description || null;
    if (data.formula !== undefined) {
      const formulaText = data.formula ? String(data.formula).trim() : null;
      if (formulaText) {
        // Same permissive syntax check as create — a payhead formula may
        // reference sibling components that only resolve at calculate time.
        let syntaxOk = true;
        let syntaxError = '';
        try {
          PayrollFormulaEngine.evaluate(formulaText, new Proxy({}, {
            get: (_t, prop) => (typeof prop === 'string' ? 1 : undefined),
          }));
        } catch (err) {
          syntaxOk = false;
          syntaxError = err.message;
        }
        if (!syntaxOk) {
          throw new AppError(AppErrorCodes.VALIDATION_ERROR, `Invalid payhead formula: ${syntaxError}`, 400);
        }
      }
      update.formula = formulaText;
    }
    if (data.isFixedByDefault !== undefined) update.isFixedByDefault = Boolean(data.isFixedByDefault);
    if (data.showOnTeamSalary !== undefined) update.showOnTeamSalary = Boolean(data.showOnTeamSalary);
    if (data.sortOrder !== undefined) update.sortOrder = Number(data.sortOrder) || 0;
    // Type cannot change once in use: employee structures already reference
    // the old value and payroll math would silently re-classify amounts.
    if (data.type !== undefined && ['EARNING', 'DEDUCTION'].includes(data.type)) update.type = data.type;
    if (data.isActive !== undefined) update.isActive = Boolean(data.isActive);
    const before = {
      code: existing.code, name: existing.name, type: existing.type, description: existing.description,
      formula: existing.formula, isFixedByDefault: existing.isFixedByDefault,
      showOnTeamSalary: existing.showOnTeamSalary, sortOrder: existing.sortOrder, isActive: existing.isActive,
    };
    const updated = await prismaClient.payrollPayhead.update({ where: { id: existing.id }, data: update });
    logger.info('Salary payhead updated', { id, by: reqUser.email });
    // Audit the exact diff — who changed which component to what. This is the
    // record that proves a later rule change did not touch history: every
    // previously-run payroll keeps the formula/amounts snapshotted at its
    // run time, regardless of this edit.
    this.writeConfigAudit(prismaClient, {
      actorId: reqUser.id,
      action: 'PAYHEAD_UPDATED',
      beforeValue: before,
      afterValue: {
        code: updated.code, name: updated.name, type: updated.type, description: updated.description,
        formula: updated.formula, isFixedByDefault: updated.isFixedByDefault,
        showOnTeamSalary: updated.showOnTeamSalary, sortOrder: updated.sortOrder, isActive: updated.isActive,
      },
    });
    return updated;
  }

  static async deletePayhead(reqUser, id) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to manage salary payheads.', 403);
    }
    await ensurePayrollSchema();
    const prismaClient = getPrisma();
    // Soft-delete: hides the payhead from Configuration & Salary Headers while
    // keeping the database row and all existing employee structures / past
    // payroll snapshots completely intact.
    await prismaClient.payrollPayhead.update({
      where: { id: Number(id) },
      data: { isActive: false, showOnTeamSalary: false, isDeleted: true, deletedAt: new Date() },
    });
    logger.info('Salary payhead removed (soft-deleted)', { id, by: reqUser.email });
    this.writeConfigAudit(prismaClient, {
      actorId: reqUser.id,
      action: 'PAYHEAD_REMOVED',
      afterValue: { id: String(id), isActive: false, isDeleted: true },
    });
  }

  // ---- Salary rules (the configurable "salary configuration") ----

  // The configured salary split lives in a single salary_rules row. The
  // table is seeded by a Prisma migration; these helpers read/update it
  // through the generated delegate.
  static async getSalaryRulesRow(prismaClient = getPrisma()) {
    return prismaClient.payrollRule.findFirst();
  }

  static async getSalaryRules(reqUser) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view salary rules.', 403);
    }
    const row = await this.getSalaryRulesRow();
    return readSalaryRulesRow(row);
  }

  static async updateSalaryRules(reqUser, data) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to update salary rules.', 403);
    }
    const prismaClient = getPrisma();
    const current = await this.getSalaryRulesRow(prismaClient);
    const next = readSalaryRulesRow(current);
    const update = {};
    for (const key of [
      'basicPct', 'hraPctOfBasic', 'pfPct', 'pfCap', 'pfWageCap',
      'esicEmployerPct', 'esicEmployeePct', 'esicWageCeiling',
      'professionTax', 'workingDaysMonth', 'notes',
    ]) {
      if (data[key] !== undefined) {
        next[key] = data[key];
        update[key] = key === 'notes' ? (data[key] || null) : data[key];
      }
    }
    // The sub-configuration blob (PF split rates + ESIC contribution periods)
    // is stored as JSON so new sub-rules don't need schema changes. The client
    // may send it parsed (as `configuration`) or pre-stringified
    // (`configurationJson`) — normalize either to the stored column.
    const blobSource = data.configurationJson !== undefined ? data.configurationJson : data.configuration;
    if (blobSource !== undefined) {
      const blob = blobSource === '' ? null : blobSource;
      update.configurationJson = blob == null ? null : (typeof blob === 'string' ? blob : JSON.stringify(blob));
      try { next.configuration = blob == null ? {} : (typeof blob === 'string' ? JSON.parse(blob) : blob); } catch { next.configuration = blob == null ? {} : {}; }
    }
    // The seeded row id is stable (migration inserts id = 1); resolve it so
    // the update is never a blind upsert.
    if (!current) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Salary rules row not found.', 404);
    }
    await prismaClient.payrollRule.update({ where: { id: current.id }, data: update });
    logger.info('Salary rules updated', { by: reqUser.email, diff: Object.keys(update) });
    // Audit the before/after rules so a "PF 12% -> 15% this month" change is
    // fully traceable. Nothing here rewrites history: payroll records that
    // already ran keep the statutory settings snapshotted at their run time
    // (statutorySnapshotJson), so old months stay at the old rates.
    this.writeConfigAudit(prismaClient, {
      actorId: reqUser.id,
      action: 'SALARY_RULES_UPDATED',
      beforeValue: next,
      afterValue: { ...next, ...update },
    });
    return this.getSalaryRules(reqUser);
  }

  /** Preview split for a CTC using the current rules — the same engine the
      structure-creation flow uses when HR accepts the standard split. */
  static async previewSalarySplit(reqUser, ctc) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to preview salary splits.', 403);
    }
    const row = await this.getSalaryRulesRow();
    return standardSalarySplit(ctc, readSalaryRulesRow(row));
  }

  static async getEmployeeProfileId(userId) {
    const profile = await getPrisma().employeeProfile.findUnique({
      where: { userId },
      select: { id: true, employeeCode: true, firstName: true, lastName: true },
    });
    return profile;
  }

  /**
   * The client's /employees API hands the UI `employees.id`, but the whole
   * payroll family (salary_structures, payroll_records, ...) is keyed by
   * `employee_profiles.id` — two separate auto-increment sequences that
   * diverged early (profiles only exist for employees with a login). Feeding
   * one id into the other table either 404s or, worse, attaches payroll to
   * the wrong person. This resolver walks the userId link and accepts either
   * key, so existing callers that already pass a profile id keep working:
   *
   *   employees.id  → users.id (employees.userId) → employee_profiles.id
   *   profile.id    → verified against employee_profiles, passed through
   *
   * Returns the profile id, or null when the employee has no login-linked
   * profile (payroll needs one, so callers should 404 in that case).
   */
  static async resolveProfileId(prismaClient, employeeId) {
    const idNum = Number(employeeId);
    if (!Number.isFinite(idNum) || idNum <= 0) return null;

    const empRows = await prismaClient.$queryRawUnsafe(
      'SELECT userId FROM employees WHERE id = ? LIMIT 1',
      idNum
    );

    // If the id EXISTS in the employees table it is an employees.id — follow
    // the userId link and be done: return the profile id, or null when the
    // employee has no login-linked profile. It must NOT fall through to the
    // profile check: employees.id N can equal employee_profiles.id N for a
    // completely different person, and re-interpreting it would attach the
    // structure/payroll to the wrong employee.
    if (empRows && empRows.length) {
      const userId = empRows[0].userId;
      if (!userId) return null;
      const profRows = await prismaClient.$queryRawUnsafe(
        'SELECT id FROM employee_profiles WHERE userId = ? LIMIT 1',
        Number(userId)
      );
      return profRows && profRows.length ? Number(profRows[0].id) : null;
    }

    // Not an employees.id: the caller likely already passed a profile id
    // (e.g. restoring a selection from the structures list) — accept it only
    // when it actually exists.
    const profCheck = await prismaClient.$queryRawUnsafe(
      'SELECT id FROM employee_profiles WHERE id = ? LIMIT 1',
      idNum
    );
    if (profCheck && profCheck.length) return idNum;

    return null;
  }

  // ---- Salary Structure ----

  static async createSalaryStructure(reqUser, data) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to manage salary structures.', 403);
    }

    const { employeeId, monthlyCTC, currency, isActive, effectiveFrom, effectiveTo, components } = data;

    const prismaClient = getPrisma();

    // The client sends employees.id; the payroll family is keyed by
    // employee_profiles.id. Resolve across the userId link so both work.
    const profileId = await this.resolveProfileId(prismaClient, employeeId);
    const employee = profileId
      ? await prismaClient.employeeProfile.findUnique({ where: { id: profileId } })
      : null;

    if (!employee) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found. Payroll requires a login-linked employee profile.', 404);
    }

    // All downstream writes use the profile id as the canonical key.
    const ownerProfileId = profileId;

    // salary_structures now keeps an effective-dated revision chain per
    // employee (the hard employeeId unique key was dropped), so "already
    // exists" means an open structure (active, no end date) is in place.
    const openStructure = await this.findOpenSalaryStructure(prismaClient, ownerProfileId);

    if (openStructure) {
      throw new AppError(PayrollErrorCodes.SALARY_STRUCTURE_EXISTS, 'An active salary structure already exists for this employee.', 409);
    }

    const rules = readSalaryRulesRow(await this.getSalaryRulesRow(prismaClient));

    // When HR does not supply explicit components, auto-generate the standard
    // split from the configured rules (salary-register behaviour). The
    // structure stores EARNINGS only — PF/ESI/PT are statutory and are
    // applied fresh by the engine at every payroll run, so the structure
    // stays clean and the run stays correct (no double-deduction possible).
    let structureComponents = components || [];
    if (structureComponents.length === 0) {
      const split = standardSalarySplit(monthlyCTC, rules);
      structureComponents = split.earnings.map((c, i) => ({
        name: c.name,
        description: c.code ? `Auto-split · ${c.code}` : null,
        type: c.type,
        calculationType: 'FIXED',
        amount: c.amount,
        sortOrder: i,
        isActive: true,
      }));
    }

    this.validateStructureComponents(structureComponents);

    const structure = await prismaClient.salaryStructure.create({
      data: {
        employeeId: ownerProfileId,
        monthlyCTC,
        currency: currency || 'INR',
        isActive: isActive !== undefined ? isActive : true,
        effectiveFrom: new Date(effectiveFrom),
        effectiveTo: effectiveTo ? new Date(effectiveTo) : null,
        components: {
          create: structureComponents.map((c) => ({
            name: c.name,
            description: c.description || null,
            type: c.type,
            calculationType: c.calculationType || 'FIXED',
            amount: c.amount ?? null,
            percentage: c.percentage ?? null,
            formula: c.formula || null,
            sortOrder: c.sortOrder || 0,
            isActive: c.isActive !== undefined ? c.isActive : true,
          })),
        },
      },
      include: {
        components: { where: { isActive: true }, orderBy: { sortOrder: 'asc' } },
      },
    });

    logger.info(`Salary structure created for employee ${employee.employeeCode} by ${reqUser.email}`);

    return {
      id: structure.id,
      employeeId: structure.employeeId,
      monthlyCTC: structure.monthlyCTC,
      currency: structure.currency,
      isActive: structure.isActive,
      effectiveFrom: structure.effectiveFrom,
      effectiveTo: structure.effectiveTo,
      createdAt: structure.createdAt,
      components: structure.components,
    };
  }

  /**
   * The Salary-tab "Calculate" engine. Builds the component set from the
   * organisation's payhead catalog (active payheads), evaluates each payhead's
   * formula (configured in the Calculation section) against the entered CTC,
   * and returns monthly + annual figures for every component. With
   * `persist` it writes the result as the employee's open salary structure.
   *
   * Component mapping (payhead → structure component):
   *   - payhead has a formula   -> calculationType FORMULA (the formula)
   *   - payhead has no formula  -> calculationType FIXED, amount 0
   * The "tick to consider on payslip" choice is the payhead's isActive flag;
   * HR can also pass explicit per-component overrides (amount / included)
   * from the Salary tab before persisting.
   */
  static async calculateSalaryStructure(reqUser, { employeeId, monthlyCTC, persist = false, overrides = [] }) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to calculate salary.', 403);
    }
    await ensurePayrollSchema();
    const ctc = Number(monthlyCTC);
    if (!Number.isFinite(ctc) || ctc <= 0) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'CTC must be a positive number.', 400);
    }
    const prismaClient = getPrisma();
    const profileId = await this.resolveProfileId(prismaClient, employeeId);
    if (!profileId) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found. Payroll requires a login-linked employee profile.', 404);
    }

    const payheads = await prismaClient.payrollPayhead.findMany({
      where: { isActive: true, isDeleted: false },
      orderBy: [{ type: 'asc' }, { sortOrder: 'asc' }, { id: 'asc' }],
    });
    if (!payheads.length) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'No salary components (payheads) are configured. Add them under Configuration → Calculation first.', 400);
    }

    // Build the component set: one entry per active payhead. Overrides from
    // the Salary tab win over the payhead defaults (per-component amount /
    // formula / inclusion toggle).
    const overrideByCode = new Map(
      (overrides || []).filter((o) => o && o.code).map((o) => [String(o.code).toUpperCase(), o])
    );
    const structureComponents = payheads.map((p) => {
      const ov = overrideByCode.get(p.code.toUpperCase()) || {};
      const formula = ov.formula !== undefined ? ov.formula : p.formula;
      const included = ov.included !== undefined ? Boolean(ov.included) : true;
      return {
        payheadCode: p.code,
        name: p.name,
        type: p.type,
        displayOnPayslip: p.displayOnPayslip !== false,
        included,
        calculationType: formula && String(formula).trim() ? 'FORMULA' : 'FIXED',
        formula: formula && String(formula).trim() ? String(formula).trim() : null,
        amount: ov.amount !== undefined && ov.amount !== null && ov.amount !== '' ? Number(ov.amount) : 0,
      };
    });

    const round = (n) => Math.round(n * 100) / 100;

    // ---- Statutory single source of truth --------------------------------
    // Basic / HRA / Special (balancing) / Gross / PF / ESIC are solved by
    // the statutory split engine from CTC — NOT from per-payhead formulas,
    // which is what caused the circular GROSS/SA/PF dead end. Only CUSTOM
    // earning payheads (DA, CBA, …) and non-statutory deduction payheads
    // (TDS, …) carry configured amounts/formulas.
    const rules = readSalaryRulesRow(await this.getSalaryRulesRow(prismaClient));
    const profile = await prismaClient.employeePayrollProfile.findUnique({ where: { employeeId: profileId } });
    const esiOverride =
      profile?.esiOverride || (profile?.esiApplicable === true ? 'ON' : profile?.esiApplicable === false ? 'OFF' : 'AUTO');

    const resolved = resolveComponentSet({
      ctc,
      rules,
      structureComponents,
      esiOverride,
      pfOnActualBasic: Boolean(profile?.pfOnActualBasic),
    });
    if (!resolved.valid) {
      const code = resolved.reason === 'CTC_RECONCILE'
        ? PayrollErrorCodes.CTC_RECONCILE_MISMATCH
        : AppErrorCodes.VALIDATION_ERROR;
      throw new AppError(code, resolved.message, 400);
    }
    const { computed, warnings, esicApplies, gross, pfWage } = resolved;

    // PT: surface a visible warning when Gender is not set in Personal Details.
    const employeeGender = await this.resolveEmployeeGender(prismaClient, employeeId, profileId, profile);
    if (!employeeGender) {
      warnings.push('Professional Tax will be 0: Gender is not set. Set Gender under Personal Details.');
    }

    let persisted = null;
    if (persist) {
      // Persist EARNINGS only (Basic / HRA / custom earnings / balancing
      // figure). Statutory deductions (PF / ESIC / PT) are NOT structure
      // components — they are applied fresh by the statutory engine at every
      // payroll run, so the structure stays clean and the run stays correct.
      const persisting = computed.filter((c) => c.type === 'EARNING');
      const structureComponentsForWrite = persisting.map((c, i) => ({
        name: c.name,
        description: c.code,
        type: c.type,
        calculationType: 'FIXED',
        amount: c.monthly,
        percentage: null,
        formula: null,
        payheadCode: c.code,
        sortOrder: i,
        isActive: true,
      }));
      this.validateStructureComponents(structureComponentsForWrite);
      const owner = await prismaClient.employeeProfile.findUnique({ where: { id: profileId } });
      const openStructure = await this.findOpenSalaryStructure(prismaClient, profileId);
      if (openStructure) {
        await prismaClient.salaryStructure.update({
          where: { id: openStructure.id },
          data: {
            monthlyCTC: ctc,
            effectiveFrom: new Date(),
            components: {
              deleteMany: {},
              create: structureComponentsForWrite.map((c) => ({
                ...c,
                description: c.description || null,
              })),
            },
          },
        });
        persisted = { structureId: openStructure.id };
      } else {
        const created = await prismaClient.salaryStructure.create({
          data: {
            employeeId: profileId,
            monthlyCTC: ctc,
            currency: 'INR',
            isActive: true,
            effectiveFrom: new Date(),
            effectiveTo: null,
            components: {
              create: structureComponentsForWrite.map((c) => ({
                name: c.name,
                description: c.description || null,
                type: c.type,
                calculationType: c.calculationType,
                amount: c.amount,
                percentage: c.percentage,
                formula: c.formula,
                payheadCode: c.payheadCode,
                sortOrder: c.sortOrder,
                isActive: c.isActive,
              })),
            },
          },
        });
        persisted = { structureId: created.id };
      }
      void owner;
    }

    const grossMonthly = round(computed.filter((c) => c.type === 'EARNING').reduce((s, c) => s + c.monthly, 0));
    const grossAnnual = round(computed.filter((c) => c.type === 'EARNING').reduce((s, c) => s + c.annual, 0));
    const deductionsMonthly = round(computed.filter((c) => c.type === 'DEDUCTION').reduce((s, c) => s + c.monthly, 0));
    const deductionsAnnual = round(computed.filter((c) => c.type === 'DEDUCTION').reduce((s, c) => s + c.annual, 0));
    const memoMonthly = round(computed.filter((c) => c.type === 'MEMO').reduce((s, c) => s + c.monthly, 0));

    return {
      monthlyCTC: ctc,
      annualCTC: round(ctc * 12),
      gross,
      grossMonthly,
      pfWage,
      components: computed,
      employerContributions: computed.filter((c) => c.type === 'MEMO'),
      totals: {
        grossMonthly,
        grossAnnual,
        deductionsMonthly,
        deductionsAnnual,
        memoMonthly,
        netMonthly: round(grossMonthly - deductionsMonthly),
        netAnnual: round(grossAnnual - deductionsAnnual),
      },
      warnings,
      esicApplies: esicApplies,
      persisted,
    };
  }

  /**
   * Configuration change history: the PAYHEAD_* / SALARY_RULES_* rows in
   * payroll_audit_logs (before/after JSON), newest first. This is the trail
   * that proves, e.g., PF ran at 12% in October and was changed to 15% on
   * the 3rd — while October's record kept its 12%-based snapshot.
   */
  static async listConfigAudit(reqUser, limit = 50) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view payroll audit.', 403);
    }
    const prismaClient = getPrisma();
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const rows = await prismaClient.payrollAuditLog.findMany({
      where: {
        payrollRecordId: null,
        OR: [
          { action: { startsWith: 'PAYHEAD_' } },
          { action: { startsWith: 'SALARY_RULES' } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: safeLimit,
    });
    return rows.map((r) => ({
      id: String(r.id),
      action: r.action,
      actorId: r.actorId == null ? null : String(r.actorId),
      before: r.beforeValue ? JSON.parse(r.beforeValue) : null,
      after: r.afterValue ? JSON.parse(r.afterValue) : null,
      at: r.createdAt,
    }));
  }

  /**
   * Config-level "what will the complete calculation look like" preview for
   * editing a salary component: runs the same formula engine over the whole
   * active payhead catalog (with the in-progress edit applied to one payhead)
   * against a hypothetical monthly CTC — no employee involved, nothing
   * persisted. Shown inside the edit modal so HR sees every component's
   * resulting amount before saving.
   */
  static async previewPayheadEdit(reqUser, { monthlyCTC, payheadCode, formula, included = true }) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to preview salary calculations.', 403);
    }
    await ensurePayrollSchema();
    const ctc = Number(monthlyCTC);
    if (!Number.isFinite(ctc) || ctc <= 0) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'CTC must be a positive number.', 400);
    }
    const prismaClient = getPrisma();
    const payheads = await prismaClient.payrollPayhead.findMany({
      where: { isActive: true, isDeleted: false },
      orderBy: [{ type: 'asc' }, { sortOrder: 'asc' }, { id: 'asc' }],
    });
    if (!payheads.length) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'No active salary components to preview.', 400);
    }
    const round = (n) => Math.round(n * 100) / 100;
    const code = String(payheadCode || '').trim().toUpperCase();

    // The full component set, with the in-progress edit applied to one row.
    // Shapes match calculateSalaryStructure's structureComponents so the
    // preview runs through the EXACT same resolver as the Salary tab.
    const rows = payheads.map((p) => {
      const isTarget = p.code.toUpperCase() === code && code !== '';
      const effFormula = isTarget
        ? (formula && String(formula).trim() ? String(formula).trim() : null)
        : (p.formula && String(p.formula).trim() ? String(p.formula).trim() : null);
      return {
        payheadCode: p.code,
        name: p.name,
        type: p.type,
        displayOnPayslip: p.displayOnPayslip !== false,
        included: isTarget ? Boolean(included) : true,
        calculationType: effFormula ? 'FORMULA' : 'FIXED',
        formula: effFormula,
        amount: 0,
      };
    });

    // Config-level preview: no employee profile, so AUTO ESIC derivation and
    // the statutory engine's default ceilings — identical to the calculate
    // path's engine, driven by the live salary_rules row.
    const rules = readSalaryRulesRow(await this.getSalaryRulesRow(prismaClient));
    const resolved = resolveComponentSet({
      ctc,
      rules,
      structureComponents: rows,
      esiOverride: 'AUTO',
      pfOnActualBasic: false,
    });
    if (!resolved.valid) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, resolved.message, 400);
    }
    const { computed, warnings } = resolved;
    const grossMonthly = round(computed.filter((c) => c.type === 'EARNING').reduce((s, c) => s + c.monthly, 0));
    const deductionsMonthly = round(computed.filter((c) => c.type === 'DEDUCTION').reduce((s, c) => s + c.monthly, 0));
    return {
      monthlyCTC: ctc,
      annualCTC: round(ctc * 12),
      components: computed,
      warnings,
      totals: {
        grossMonthly,
        grossAnnual: round(grossMonthly * 12),
        deductionsMonthly,
        deductionsAnnual: round(deductionsMonthly * 12),
        netMonthly: round(grossMonthly - deductionsMonthly),
        netAnnual: round((grossMonthly - deductionsMonthly) * 12),
      },
      // Only affects future runs: this preview (and any later save) never
      // touches already-run payrolls, which keep their frozen snapshots.
      note: 'Preview only — changes apply to future payroll runs. Previously run months keep their saved values.',
    };
  }

  /**
   * Resolve an employee's Gender ('MALE' | 'FEMALE' | null) from Personal
   * Details (employee_personal_profiles.gender), falling back to legacy
   * employee_payroll_profiles.gender / ptCategory.
   */
  static async resolveEmployeeGender(prismaClient, employeeId, profileId = null, payrollProfile = null) {
    try {
      const empId = Number(employeeId);
      const profId = Number(profileId || payrollProfile?.employeeId || 0);
      const rows = await prismaClient.$queryRawUnsafe(
        `SELECT pp.gender
         FROM employee_personal_profiles pp
         LEFT JOIN employees e ON e.employeeCode = pp.employeeCode
         LEFT JOIN employee_profiles ep ON ep.employeeCode = pp.employeeCode
         WHERE (e.id = ? OR ep.id = ?) AND pp.gender IS NOT NULL AND pp.gender <> ''
         LIMIT 1`,
        Number.isFinite(empId) ? empId : -1,
        Number.isFinite(profId) && profId > 0 ? profId : -1
      );
      const fromPersonal = rows && rows.length ? String(rows[0].gender || '').trim().toUpperCase() : '';
      if (fromPersonal === 'MALE' || fromPersonal === 'FEMALE') return fromPersonal;
    } catch {
      // employee_personal_profiles may not exist yet in unit-test / fresh DBs
    }
    const fromProfile = String(payrollProfile?.gender || payrollProfile?.ptCategory || '').trim().toUpperCase();
    return fromProfile === 'MALE' || fromProfile === 'FEMALE' ? fromProfile : null;
  }

  /**
   * Simple Indian Professional Tax (Maharashtra PT Act, 1975 — amended 2023):
   *   Male:   <= 7,500 -> 0 | 7,501–10,000 -> 175 | > 10,000 -> 200 (300 in Feb)
   *   Female: <= 25,000 -> 0 | > 25,000 -> 200 (300 in Feb)
   */
  static computeIndianProfessionalTax(grossMonthly, gender, isFebruary = false) {
    const g = Math.ceil(Number(grossMonthly) || 0);
    const cat = String(gender || '').trim().toUpperCase();
    if (cat === 'FEMALE') {
      if (g <= 25000) return 0;
      return isFebruary ? 300 : 200;
    }
    if (cat === 'MALE') {
      if (g <= 7500) return 0;
      if (g <= 10000) return 175;
      return isFebruary ? 300 : 200;
    }
    return 0;
  }

  /**
   * Calculate a single salary component row on the Team -> Salary tab.
   * Uses the payhead's configured formula (evaluated with CTC + already-calculated
   * sibling rows + statutory engine fallback values), or falls back to the
   * statutory split / manual amount when the payhead has no formula.
   */
  static async calculateSalaryRow(reqUser, { employeeId, monthlyCTC = 0, code, currentValues = {}, manualAmount = null }) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to calculate salary.', 403);
    }
    await ensurePayrollSchema();
    const prismaClient = getPrisma();
    const profileId = await this.resolveProfileId(prismaClient, employeeId);
    if (!profileId) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found. Payroll requires a login-linked employee profile.', 404);
    }

    const codeUpper = String(code || '').trim().toUpperCase();
    if (!codeUpper) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Component code is required.', 400);
    }
    const payhead = await prismaClient.payrollPayhead.findUnique({ where: { code: codeUpper } });
    if (!payhead) {
      throw new AppError(AppErrorCodes.NOT_FOUND, `Salary component "${codeUpper}" not found.`, 404);
    }

    const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const ctc = Number(monthlyCTC) > 0 ? round(monthlyCTC) : 0;
    const rules = readSalaryRulesRow(await this.getSalaryRulesRow(prismaClient));
    const profile = await prismaClient.employeePayrollProfile.findUnique({ where: { employeeId: profileId } });
    const esiOverride =
      profile?.esiOverride || (profile?.esiApplicable === true ? 'ON' : profile?.esiApplicable === false ? 'OFF' : 'AUTO');

    let solved = null;
    if (ctc > 0) {
      solved = solveCtcSplit({
        ctc,
        basicPct: Number(rules.basicPct) || 0,
        hraPct: Number(rules.hraPctOfBasic) || 0,
        pfPct: Number(rules.pfPct) || 0,
        pfWageCap: Number(rules.pfWageCap) || 25000,
        esicWageCeiling: Number(rules.esicWageCeiling) || 21000,
        esicEmployeePct: Number(rules.esicEmployeePct) || 0,
        esicEmployerPct: Number(rules.esicEmployerPct) || 0,
        esiOverride,
        pfOnActualBasic: Boolean(profile?.pfOnActualBasic),
      });
    }

    // Build evaluation context: CTC + statutory defaults + already-calculated sibling rows
    const values = {
      CTC: ctc,
      MONTHLY_CTC: ctc,
      ANNUAL_CTC: round(ctc * 12),
    };
    if (solved && solved.valid) {
      values.GROSS = solved.gross;
      values.BASIC = solved.basic;
      values.HRA = solved.hra;
      values.PF = solved.empPF;
      values.ESI = solved.empESI;
      values.PF_ER = solved.emrPF;
      values.ESI_ER = solved.emrESI;
    }
    if (currentValues && typeof currentValues === 'object') {
      let calculatedPfEmp = null;
      let calculatedPfEr = null;
      let calculatedEsiEmp = null;
      let calculatedEsiEr = null;
      let calculatedEarningsSum = 0;

      for (const [k, v] of Object.entries(currentValues)) {
        const num = Number(v);
        if (!Number.isFinite(num)) continue;
        const ku = String(k).toUpperCase();
        values[ku] = num;
        values[PayrollFormulaEngine.identifierFor(k)] = num;

        const isPf = /PF|EPF/.test(ku);
        const isEsi = /ESI/.test(ku);
        const isEmployer = /_ER$|EMPLOYER|2$/.test(ku);
        const isDeductionCode = isPf || isEsi || ku === 'PT' || ku === 'TDS' || ku === 'GROSS' || ku === 'CTC';

        if (isPf) {
          if (isEmployer) calculatedPfEr = num;
          else calculatedPfEmp = num;
        } else if (isEsi) {
          if (isEmployer) calculatedEsiEr = num;
          else calculatedEsiEmp = num;
        } else if (!isDeductionCode) {
          calculatedEarningsSum += num;
        }
      }

      // Bind actual calculated PF / ESI rows (e.g. EPF@25K = 3000) to PF / PF_ER / ESI / ESI_ER
      // so formulas like "CTC-Basic-HRA-PF" use the exact selected PF rather than a fallback estimate.
      if (calculatedPfEr !== null) values.PF_ER = calculatedPfEr;
      if (calculatedPfEmp !== null) values.PF = calculatedPfEmp;
      else if (calculatedPfEr !== null) values.PF = calculatedPfEr;

      if (calculatedEsiEr !== null) values.ESI_ER = calculatedEsiEr;
      if (calculatedEsiEmp !== null) values.ESI = calculatedEsiEmp;

      if (calculatedEarningsSum > 0 && !('GROSS' in currentValues)) {
        values.GROSS = round(calculatedEarningsSum);
      }
    }

    const formulaText = payhead.formula ? String(payhead.formula).trim() : '';
    const hasRealFormula = Boolean(formulaText && formulaText !== '0');
    const isPtRow = codeUpper === 'PT' || /professional tax/i.test(payhead.name || '');
    const isEsiRow = ['ESI', 'ESIC', 'ESI_EMP', 'ESI_ER'].includes(codeUpper) || /^esi/i.test(payhead.name || '');
    let monthly = 0;
    let annualOverride = null;

    if (isPtRow && !hasRealFormula) {
      const gender = await this.resolveEmployeeGender(prismaClient, employeeId, profileId, profile);
      const earningsFromCurrent = Object.entries(currentValues || {})
        .filter(([k]) => !['GROSS', 'CTC', 'PF', 'EPF', 'EPF@25K', 'PF_ER', 'ESI', 'ESIC', 'ESI_EMP', 'ESI_ER', 'PT', 'TDS'].includes(String(k).toUpperCase()))
        .reduce((acc, [, v]) => acc + (Number(v) || 0), 0);
      const grossForPt = earningsFromCurrent > 0 ? earningsFromCurrent : (solved ? solved.gross : ctc);
      monthly = round(this.computeIndianProfessionalTax(grossForPt, gender, false));
      const febPt = round(this.computeIndianProfessionalTax(grossForPt, gender, true));
      // Maharashtra PT annual total: 11 normal months + February (Rs. 300 on top slab -> Rs. 2,500/yr)
      annualOverride = round(monthly * 11 + febPt);
    } else if (hasRealFormula) {
      const missing = PayrollFormulaEngine.dependencies(formulaText).filter((dep) => !(dep in values));
      if (missing.length > 0) {
        throw new AppError(
          AppErrorCodes.VALIDATION_ERROR,
          `Cannot calculate ${payhead.name}: calculate ${missing.join(', ')} first or enter Annual CTC.`,
          400
        );
      }
      const evaluated = PayrollFormulaEngine.evaluate(formulaText, values);
      if (isEsiRow) {
        const esicCeiling = Number(rules.esicWageCeiling) || 21000;
        const grossForEsi = Number(values.GROSS) || 0;
        if (esiOverride === 'OFF' || (esiOverride !== 'ON' && grossForEsi > esicCeiling)) {
          monthly = 0;
        } else {
          // Statutory ESIC: always rounded UP to the nearest whole rupee
          monthly = evaluated > 0 ? Math.ceil(evaluated - 1e-9) : 0;
        }
      } else {
        monthly = round(evaluated);
      }
      if (monthly < 0) {
        throw new AppError(AppErrorCodes.VALIDATION_ERROR, `Component "${payhead.name}" computed a negative amount.`, 400);
      }
    } else if (manualAmount !== null && manualAmount !== undefined && manualAmount !== '' && Number(manualAmount) > 0) {
      monthly = round(Number(manualAmount));
    } else if (solved && solved.valid) {
      const isBalancing = ['SPL', 'SA'].includes(codeUpper) || /special allowance/i.test(payhead.name || '');
      if (codeUpper === 'BASIC') {
        monthly = solved.basic;
      } else if (codeUpper === 'HRA') {
        const basicBase = Number(currentValues?.BASIC) > 0 ? Number(currentValues.BASIC) : solved.basic;
        monthly = round((basicBase * (Number(rules.hraPctOfBasic) || 30)) / 100);
      } else if (isBalancing) {
        // Balancing figure: Gross minus all other already-calculated earnings (or statutory special)
        const otherEarningsSum = Object.entries(currentValues || {})
          .filter(([k]) => !['SPL', 'SA', 'GROSS', 'CTC', 'PF', 'EPF', 'EPF@25K', 'PF_ER', 'ESI', 'ESIC', 'ESI_EMP', 'ESI_ER', 'PT', 'TDS'].includes(String(k).toUpperCase()))
          .reduce((acc, [, v]) => acc + (Number(v) || 0), 0);
        monthly = otherEarningsSum > 0 ? round(Math.max(0, solved.gross - otherEarningsSum)) : solved.special;
      } else if (['PF', 'EPF', 'EPF@25K'].includes(codeUpper) || /^provident fund/i.test(payhead.name || '')) {
        monthly = /employer/i.test(payhead.name || '') || codeUpper === 'PF_ER' ? solved.emrPF : solved.empPF;
      } else if (codeUpper === 'PF_ER') {
        monthly = solved.emrPF;
      } else if (['ESI', 'ESIC', 'ESI_EMP'].includes(codeUpper) || /^esi/i.test(payhead.name || '')) {
        monthly = /employer/i.test(payhead.name || '') || codeUpper === 'ESI_ER' ? solved.emrESI : solved.empESI;
      } else if (codeUpper === 'ESI_ER') {
        monthly = solved.emrESI;
      } else if (codeUpper === 'PT') {
        const gender = await this.resolveEmployeeGender(prismaClient, employeeId, profileId, profile);
        const earningsFromCurrent = Object.entries(currentValues || {})
          .filter(([k]) => !['GROSS', 'CTC', 'PF', 'EPF', 'EPF@25K', 'PF_ER', 'ESI', 'ESIC', 'ESI_EMP', 'ESI_ER', 'PT', 'TDS'].includes(String(k).toUpperCase()))
          .reduce((acc, [, v]) => acc + (Number(v) || 0), 0);
        const grossForPt = earningsFromCurrent > 0 ? earningsFromCurrent : (solved ? solved.gross : 0);
        monthly = round(this.computeIndianProfessionalTax(grossForPt, gender, false));
      } else {
        monthly = round(Number(manualAmount) || 0);
      }
    } else {
      monthly = round(Number(manualAmount) || 0);
    }

    return {
      code: payhead.code,
      name: payhead.name,
      type: payhead.type,
      formula: formulaText,
      monthly,
      annual: annualOverride !== null ? annualOverride : round(monthly * 12),
    };
  }

  /**
   * Save the HR-selected and calculated salary components for an employee
   * and freeze the structure so further edits require explicit unfreezing.
   */
  static async saveAndFreezeSalaryStructure(reqUser, { employeeId, monthlyCTC, components = [], freeze = true }) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to save salary structures.', 403);
    }
    await ensurePayrollSchema();
    const prismaClient = getPrisma();
    const profileId = await this.resolveProfileId(prismaClient, employeeId);
    if (!profileId) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found. Payroll requires a login-linked employee profile.', 404);
    }

    const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const validComponents = (components || []).filter((c) => c && c.code && c.name);
    if (!validComponents.length) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Select and calculate at least one salary component before saving.', 400);
    }
    const earnings = validComponents.filter((c) => c.type === 'EARNING');
    if (!earnings.length) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'At least one earning component is required.', 400);
    }

    const computedCtc = round(Number(monthlyCTC) || 0);
    if (computedCtc <= 0) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Monthly CTC must be greater than zero.', 400);
    }

    const openStructure = await this.findOpenSalaryStructure(prismaClient, profileId);
    if (openStructure && openStructure.isFrozen) {
      throw new AppError(
        AppErrorCodes.CONFLICT,
        'Salary structure is currently frozen. Click Enable Modification before saving changes.',
        409
      );
    }

    const structureComponentsForWrite = validComponents.map((c, i) => ({
      name: String(c.name).trim(),
      description: String(c.code).trim().toUpperCase(),
      type: c.type === 'DEDUCTION' ? 'DEDUCTION' : 'EARNING',
      calculationType: 'FIXED',
      amount: round(Number(c.monthly) || 0),
      percentage: null,
      formula: c.formula ? String(c.formula).trim() : null,
      payheadCode: String(c.code).trim().toUpperCase(),
      sortOrder: i,
      isActive: true,
    }));

    const now = new Date();
    const freezeData = freeze
      ? { isFrozen: true, frozenAt: now, frozenBy: reqUser.id ? Number(reqUser.id) : null }
      : { isFrozen: false, frozenAt: null, frozenBy: null };

    // Always preserve previous entries as historical salary milestones:
    // close the prior open structure (effectiveTo = now, isActive = false)
    // and create a new effective-dated revision linked via revisionOf.
    const saved = await prismaClient.$transaction(async (tx) => {
      if (openStructure) {
        await tx.salaryStructure.update({
          where: { id: openStructure.id },
          data: {
            effectiveTo: now,
            isActive: false,
            isFrozen: true,
          },
        });
      }
      return tx.salaryStructure.create({
        data: {
          employeeId: profileId,
          monthlyCTC: computedCtc,
          currency: 'INR',
          isActive: true,
          effectiveFrom: now,
          effectiveTo: null,
          revisionOf: openStructure ? openStructure.id : null,
          revisedBy: reqUser.id ? Number(reqUser.id) : null,
          ...freezeData,
          components: {
            create: structureComponentsForWrite,
          },
        },
        include: {
          components: { where: { isActive: true }, orderBy: { sortOrder: 'asc' } },
        },
      });
    });

    logger.info(`Salary structure ${saved.id} saved${freeze ? ' and frozen' : ''} by ${reqUser.email}`);
    this.writeConfigAudit(prismaClient, {
      actorId: reqUser.id,
      action: freeze ? 'SALARY_STRUCTURE_FROZEN' : 'SALARY_STRUCTURE_SAVED',
      afterValue: { structureId: saved.id, employeeId: profileId, monthlyCTC: computedCtc, isFrozen: saved.isFrozen },
    });

    return {
      id: saved.id,
      employeeId: saved.employeeId,
      monthlyCTC: saved.monthlyCTC,
      currency: saved.currency,
      isActive: saved.isActive,
      isFrozen: Boolean(saved.isFrozen),
      frozenAt: saved.frozenAt,
      frozenBy: saved.frozenBy,
      effectiveFrom: saved.effectiveFrom,
      effectiveTo: saved.effectiveTo,
      createdAt: saved.createdAt,
      components: saved.components,
    };
  }

  /**
   * Unfreeze a frozen salary structure so HR can modify it again.
   */
  static async unfreezeSalaryStructure(reqUser, structureId) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to modify salary structures.', 403);
    }
    await ensurePayrollSchema();
    const prismaClient = getPrisma();
    const existing = await prismaClient.salaryStructure.findUnique({ where: { id: Number(structureId) } });
    if (!existing) {
      throw new AppError(PayrollErrorCodes.SALARY_STRUCTURE_NOT_FOUND, 'Salary structure not found.', 404);
    }

    const updated = await prismaClient.salaryStructure.update({
      where: { id: existing.id },
      data: { isFrozen: false, frozenAt: null, frozenBy: null },
      include: {
        components: { where: { isActive: true }, orderBy: { sortOrder: 'asc' } },
      },
    });

    logger.info(`Salary structure ${updated.id} unfrozen for modification by ${reqUser.email}`);
    this.writeConfigAudit(prismaClient, {
      actorId: reqUser.id,
      action: 'SALARY_STRUCTURE_UNFROZEN',
      beforeValue: { structureId: existing.id, isFrozen: existing.isFrozen },
      afterValue: { structureId: updated.id, isFrozen: false },
    });

    return {
      id: updated.id,
      employeeId: updated.employeeId,
      monthlyCTC: updated.monthlyCTC,
      currency: updated.currency,
      isActive: updated.isActive,
      isFrozen: Boolean(updated.isFrozen),
      frozenAt: updated.frozenAt,
      frozenBy: updated.frozenBy,
      effectiveFrom: updated.effectiveFrom,
      effectiveTo: updated.effectiveTo,
      createdAt: updated.createdAt,
      components: updated.components,
    };
  }

  static async updateSalaryStructure(reqUser, structureId, data) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to manage salary structures.', 403);
    }
    await ensurePayrollSchema();

    const existing = await getPrisma().salaryStructure.findUnique({
      where: { id: Number(structureId) },
    });

    if (!existing) {
      throw new AppError(PayrollErrorCodes.SALARY_STRUCTURE_NOT_FOUND, 'Salary structure not found.', 404);
    }

    const updateData = {};
    if (data.monthlyCTC !== undefined) updateData.monthlyCTC = data.monthlyCTC;
    if (data.currency !== undefined) updateData.currency = data.currency;
    if (data.isActive !== undefined) updateData.isActive = data.isActive;
    if (data.effectiveFrom !== undefined) updateData.effectiveFrom = new Date(data.effectiveFrom);
    if (data.effectiveTo !== undefined) updateData.effectiveTo = data.effectiveTo ? new Date(data.effectiveTo) : null;

    const structure = await getPrisma().salaryStructure.update({
      where: { id: parseInt(structureId, 10) },
      data: updateData,
      include: {
        components: { where: { isActive: true }, orderBy: { sortOrder: 'asc' } },
      },
    });

    logger.info(`Salary structure ${structureId} updated by ${reqUser.email}`);

    return {
      id: structure.id,
      employeeId: structure.employeeId,
      monthlyCTC: structure.monthlyCTC,
      currency: structure.currency,
      isActive: structure.isActive,
      isFrozen: Boolean(structure.isFrozen),
      frozenAt: structure.frozenAt,
      frozenBy: structure.frozenBy,
      effectiveFrom: structure.effectiveFrom,
      effectiveTo: structure.effectiveTo,
      createdAt: structure.createdAt,
      components: structure.components,
    };
  }

  /**
   * Return all salary structure revisions (milestones) for an employee,
   * newest first, so HR can track increments/promotions over time.
   */
  static async getSalaryHistory(reqUser, employeeId) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view salary history.', 403);
    }
    await ensurePayrollSchema();
    const prismaClient = getPrisma();
    const profileId = (await this.resolveProfileId(prismaClient, employeeId)) || Number(employeeId);

    const rows = await prismaClient.salaryStructure.findMany({
      where: { employeeId: Number(profileId) },
      orderBy: [{ effectiveFrom: 'desc' }, { id: 'desc' }],
      include: {
        components: { where: { isActive: true }, orderBy: { sortOrder: 'asc' } },
      },
    });

    return rows.map((s) => ({
      id: s.id,
      employeeId: s.employeeId,
      monthlyCTC: s.monthlyCTC,
      currency: s.currency,
      isActive: s.isActive,
      isFrozen: Boolean(s.isFrozen),
      frozenAt: s.frozenAt,
      frozenBy: s.frozenBy,
      revisionOf: s.revisionOf,
      effectiveFrom: s.effectiveFrom,
      effectiveTo: s.effectiveTo,
      createdAt: s.createdAt,
      components: s.components,
    }));
  }

  static async getSalaryStructure(reqUser, employeeId) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view salary structures.', 403);
    }
    await ensurePayrollSchema();
    const prismaClient = getPrisma();
    const profileId = (await this.resolveProfileId(prismaClient, employeeId)) || Number(employeeId);

    const structure = await this.findOpenSalaryStructure(prismaClient, profileId, {
      include: { components: { where: { isActive: true }, orderBy: { sortOrder: 'asc' } } },
    });

    if (!structure) {
      throw new AppError(PayrollErrorCodes.SALARY_STRUCTURE_NOT_FOUND, 'Salary structure not found for this employee.', 404);
    }

    return {
      id: structure.id,
      employeeId: structure.employeeId,
      monthlyCTC: structure.monthlyCTC,
      currency: structure.currency,
      isActive: structure.isActive,
      isFrozen: Boolean(structure.isFrozen),
      frozenAt: structure.frozenAt,
      frozenBy: structure.frozenBy,
      effectiveFrom: structure.effectiveFrom,
      effectiveTo: structure.effectiveTo,
      createdAt: structure.createdAt,
      components: structure.components,
    };
  }

  /**
   * Return all salary structure revisions (milestones) for an employee,
   * newest first, so HR can track increments/promotions over time.
   */
  static async getSalaryHistory(reqUser, employeeId) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view salary history.', 403);
    }
    await ensurePayrollSchema();
    const prismaClient = getPrisma();
    const profileId = (await this.resolveProfileId(prismaClient, employeeId)) || Number(employeeId);

    const rows = await prismaClient.salaryStructure.findMany({
      where: { employeeId: Number(profileId) },
      orderBy: [{ effectiveFrom: 'desc' }, { id: 'desc' }],
      include: {
        components: { where: { isActive: true }, orderBy: { sortOrder: 'asc' } },
      },
    });

    return rows.map((s) => ({
      id: s.id,
      employeeId: s.employeeId,
      monthlyCTC: s.monthlyCTC,
      currency: s.currency,
      isActive: s.isActive,
      isFrozen: Boolean(s.isFrozen),
      frozenAt: s.frozenAt,
      frozenBy: s.frozenBy,
      revisionOf: s.revisionOf,
      effectiveFrom: s.effectiveFrom,
      effectiveTo: s.effectiveTo,
      createdAt: s.createdAt,
      components: s.components,
    }));
  }

  static async listSalaryStructures(reqUser, { page = 1, departmentId = '', search = '' }) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view salary structures.', 403);
    }

    const prismaClient = getPrisma();
    const skip = (page - 1) * PAGE_SIZE;

    let employeeWhere = {};
    if (departmentId) {
      employeeWhere.departmentId = departmentId;
    }
    if (search) {
      employeeWhere.OR = [
        { employeeCode: { contains: search } },
        { firstName: { contains: search } },
        { lastName: { contains: search } },
      ];
    }

    // Resolve matching employee IDs first (no @relation on SalaryStructure)
    let matchingEmployeeIds;
    if (Object.keys(employeeWhere).length > 0) {
      const employees = await prismaClient.employeeProfile.findMany({
        where: employeeWhere,
        select: { id: true },
      });
      matchingEmployeeIds = employees.map((e) => e.id);
      if (matchingEmployeeIds.length === 0) {
        return {
          structures: [],
          pagination: { page: 1, pages: 1, total: 0 },
        };
      }
    }

    const structureWhere = { isActive: true };
    if (matchingEmployeeIds) {
      structureWhere.employeeId = { in: matchingEmployeeIds };
    }

    const [structures, total] = await Promise.all([
      prismaClient.salaryStructure.findMany({
        where: structureWhere,
        include: {
          components: { where: { isActive: true }, orderBy: { sortOrder: 'asc' } },
        },
        skip,
        take: PAGE_SIZE,
        orderBy: { createdAt: 'desc' },
      }),
      prismaClient.salaryStructure.count({ where: structureWhere }),
    ]);

    const pages = Math.ceil(total / PAGE_SIZE) || 1;

    // The structure's employeeId is an employee_profiles.id, but the UI's
    // employee picker is keyed by employees.id. Resolve both plus a display
    // name so the list is readable and "View" restores the right employee.
    const profileIds = structures.map((s) => Number(s.employeeId));
    let ownerRows = [];
    if (profileIds.length) {
      const placeholders = profileIds.map(() => '?').join(', ');
      ownerRows = await prismaClient.$queryRawUnsafe(
        `SELECT ep.id AS profileId, ep.employeeCode, ep.firstName, ep.lastName, e.id AS employeesId
         FROM employee_profiles ep
         LEFT JOIN employees e ON e.userId = ep.userId
         WHERE ep.id IN (${placeholders})`,
        ...profileIds
      );
    }
    const ownerById = new Map(
      (ownerRows || []).map((r) => [
        Number(r.profileId),
        {
          employeesId: r.employeesId != null ? String(r.employeesId) : String(r.profileId),
          employeeCode: r.employeeCode || '',
          employeeName: [r.firstName, r.lastName].filter(Boolean).join(' ') || '',
        },
      ])
    );

    return {
      structures: structures.map((s) => {
        const owner = ownerById.get(Number(s.employeeId));
        return {
          id: s.id,
          employeeId: owner ? owner.employeesId : String(s.employeeId),
          employeeCode: owner ? owner.employeeCode : '',
          employeeName: owner ? owner.employeeName : '',
          monthlyCTC: s.monthlyCTC,
          currency: s.currency,
          isActive: s.isActive,
          effectiveFrom: s.effectiveFrom,
          effectiveTo: s.effectiveTo,
          createdAt: s.createdAt,
          components: s.components,
        };
      }),
      pagination: { page, pages, total },
    };
  }

  // ---- Payroll Records ----

  static async createPayroll(reqUser, data) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to create payroll.', 403);
    }

    const { employeeId, month, year, applyAttendanceProration = false } = data;

    if (!this.isValidMonthYear(month, year)) {
      throw new AppError(PayrollErrorCodes.INVALID_PERIOD, 'Invalid month or year.', 400);
    }

    const prismaClient = getPrisma();

    // The UI hands us employees.id; payroll records are keyed by
    // employee_profiles.id. Resolve once and use the profile id throughout.
    const profileId = await this.resolveProfileId(prismaClient, employeeId);
    if (!profileId) {
      throw new AppError(PayrollErrorCodes.SALARY_STRUCTURE_NOT_FOUND, 'No payroll-linked employee profile found for this employee.', 404);
    }

    const period = await prismaClient.payrollPeriod.findFirst({
      where: { month, year, payrollGroup: null },
    });
    if (period && ['LOCKED', 'PAID'].includes(period.status)) {
      throw new AppError(PayrollErrorCodes.PAYROLL_LOCKED, 'This payroll period is locked and cannot be recalculated.', 409);
    }

    if (applyAttendanceProration) {
      await this.ensureAttendanceUpdatedForPeriod(prismaClient, Number(month), Number(year));
    }

    const salaryStructure = await this.findOpenSalaryStructure(prismaClient, profileId, {
      include: { components: { where: { isActive: true }, orderBy: { sortOrder: 'asc' } } },
    });

    if (!salaryStructure) {
      throw new AppError(PayrollErrorCodes.SALARY_STRUCTURE_NOT_FOUND, 'No salary structure found for this employee.', 404);
    }

    if (!salaryStructure.isActive) {
      throw new AppError(PayrollErrorCodes.SALARY_STRUCTURE_INACTIVE, 'Salary structure is inactive.', 400);
    }

    const payrollProfile = await prismaClient.employeePayrollProfile.findUnique({ where: { employeeId: profileId } });
    if (payrollProfile?.salaryOnHold) {
      throw new AppError(PayrollErrorCodes.PAYROLL_LOCKED, payrollProfile.holdReason || 'Salary is on hold for this employee.', 409);
    }

    const existing = await prismaClient.payrollRecord.findFirst({
      where: {
        employeeId: profileId,
        month,
        year,
      },
    });

    if (existing) {
      throw new AppError(PayrollErrorCodes.PAYROLL_ALREADY_EXISTS, 'Payroll already exists for this period.', 409);
    }

    const rawUnproratedComponents = await this.computeComponents(prismaClient, salaryStructure, month, year);
    const isTeamStructure = Boolean(salaryStructure.isFrozen)
      || (salaryStructure.components || []).some((c) => Boolean(c.payheadCode));
    const codeByCompId = new Map(
      (salaryStructure.components || []).map((c) => [c.id, c.payheadCode || ''])
    );
    const unproratedComponents = isTeamStructure
      ? rawUnproratedComponents.map((c) => {
          const code = String(codeByCompId.get(c.salaryComponentId) || '').toUpperCase();
          const isEmployer = /employer/i.test(c.name || '') || /_ER$/.test(code) || /EMPLOYER/.test(code);
          return isEmployer ? { ...c, type: 'MEMO' } : c;
        })
      : rawUnproratedComponents;
    const attendanceInputs = applyAttendanceProration
      ? await this.getAttendancePayrollInputs(reqUser, String(profileId), month, year, period?.id)
      : null;
    if (attendanceInputs && data.overrideLopDays !== undefined && data.overrideLopDays !== null) {
      const totalCal = Number(attendanceInputs.totalCalendarDays || attendanceInputs.workingDays || 30);
      const overrideLop = Math.min(totalCal, Math.max(0, Number(data.overrideLopDays) || 0));
      const paidDays = Math.max(0, Math.round((totalCal - overrideLop) * 100) / 100);
      attendanceInputs.lopDays = overrideLop;
      attendanceInputs.workingDays = totalCal;
      attendanceInputs.presentDays = paidDays;
      attendanceInputs.prorationFactor = totalCal > 0 ? Math.min(1, Math.max(0, paidDays / totalCal)) : 1;
      attendanceInputs.warnings = [
        ...(attendanceInputs.warnings || []),
        `HR adjusted LWP to ${overrideLop} day(s) (paid ${paidDays}/${totalCal}).`,
      ];
    }
    // STEP 5: PF/ESIC amounts are computed on the EARNED (prorated) amounts,
    // but ESIC ELIGIBILITY is tested on the full-month Gross (un-prorated),
    // and the configurable ceilings/rates come from salary_rules.
    const fullMonthGross = unproratedComponents
      .filter((c) => c.type === 'EARNING')
      .reduce((sum, c) => sum + Number(c.amount), 0);
    if (fullMonthGross <= 0) {
      throw new AppError(
        PayrollErrorCodes.SALARY_STRUCTURE_INACTIVE,
        'Salary structure has zero earnings. Save & Freeze it in Team -> Salary first.',
        400
      );
    }
    // Keep EARNING components at full-month gross and represent LWP as an
    // explicit DEDUCTION component: (fullMonthGross / totalCalendarDays) * lopDays.
    // HR can see the exact LWP line item in Payout Detail and either accept it
    // or delete it to release the full salary.
    const baseComponents = unproratedComponents;
    const statutoryRules = readSalaryRulesRow(await this.getSalaryRulesRow(prismaClient));
    const statutory = await this.applyStatutoryComponents(
      prismaClient, payrollProfile, baseComponents, fullMonthGross, month, year, statutoryRules,
      { preserveStructureStatutory: isTeamStructure },
    );
    // Loans / reimbursements / one-time adjustments are keyed by the profile id.
    const adjustments = await this.applyPayrollAdjustments(prismaClient, profileId, statutory.components, month, year);
    const components = [...adjustments.components];
    if (attendanceInputs && Number(attendanceInputs.lopDays) > 0) {
      const totalCal = Number(attendanceInputs.totalCalendarDays || attendanceInputs.workingDays || 30);
      const lop = Number(attendanceInputs.lopDays);
      const rawLwp = Math.round(((fullMonthGross / totalCal) * lop) * 100) / 100;
      const lwpAmount = Math.min(fullMonthGross, Math.max(0, rawLwp));
      if (lwpAmount > 0) {
        components.push({
          name: `LWP Deduction (${lop} day${lop === 1 ? '' : 's'})`,
          type: 'DEDUCTION',
          amount: lwpAmount,
          sortOrder: 9999,
          salaryComponentId: null,
        });
      }
    }

    const grossEarnings = components
      .filter((c) => c.type === 'EARNING')
      .reduce((sum, c) => sum + Number(c.amount), 0);

    const totalDeductions = components
      .filter((c) => c.type === 'DEDUCTION')
      .reduce((sum, c) => sum + Number(c.amount), 0);

    const netPay = grossEarnings - totalDeductions;

    // Immutable snapshots of everything the calculation depended on. Captured
    // once at calculation time and frozen with the record: recomputing a month
    // later must never rewrite what an already-approved record was based on.
    const structureSnapshot = {
      structureId: salaryStructure.id,
      monthlyCTC: salaryStructure.monthlyCTC,
      effectiveFrom: salaryStructure.effectiveFrom,
      components: (salaryStructure.components || []).map((c) => ({
        id: c.id, name: c.name, type: c.type, amount: c.amount, percentage: c.percentage,
        formula: c.formula, calculationType: c.calculationType, payheadCode: c.payheadCode,
        prorateAttendance: c.prorateAttendance, isActive: c.isActive,
      })),
    };
    const statutorySnapshot = {
      settings: statutory.appliedSettings || [],
      components: statutory.components
        .filter((c) => c.type !== 'EARNING' || /PF|ESI|PT|GRATUITY/i.test(c.name || ''))
        .map((c) => ({ name: c.name, type: c.type, amount: c.amount })),
      // Visible warnings frozen with the record: ESIC override conflicts,
      // contribution-period carry-over notices, PT skip reasons. Re-running
      // a month later with different settings never rewrites these.
      warnings: statutory.warnings || [],
      esic: statutory.esic || null,
      // The full PT trace (slab, basis, Feb adjustment, exemption, skip
      // reason) frozen with the record so a later rule change can never
      // rewrite this month's PT.
      professionalTax: statutory.pt?.result ? {
        stateCode: statutory.pt.stateCode,
        category: statutory.pt.category,
        finalPT: statutory.pt.result.finalPT,
        normalPT: statutory.pt.result.normalPT,
        februaryAdjustment: statutory.pt.result.februaryAdjustment,
        exemptionAmount: statutory.pt.result.exemptionAmount,
        isExempt: statutory.pt.result.isExempt,
        skipped: statutory.pt.result.skipped,
        skipReason: statutory.pt.result.skipReason,
        taxableSalaryBasis: statutory.pt.result.taxableSalaryBasis,
        applicableSlabId: statutory.pt.result.applicableSlabId,
        ruleVersion: statutory.pt.result.ruleVersion,
      } : null,
    };
    const profileSnapshot = payrollProfile ? {
      employeeId: payrollProfile.employeeId,
      stateCode: payrollProfile.stateCode,
      taxRegime: payrollProfile.taxRegime,
      pfApplicable: payrollProfile.pfApplicable,
      esiApplicable: payrollProfile.esiApplicable,
      esiOverride: payrollProfile.esiOverride ?? null,
      pfOnActualBasic: Boolean(payrollProfile.pfOnActualBasic),
      voluntaryPfRate: payrollProfile.voluntaryPfRate,
      salaryOnHold: payrollProfile.salaryOnHold,
      exitDate: payrollProfile.exitDate,
      noticePeriodDays: payrollProfile.noticePeriodDays,
    } : null;
    const adjustmentsSnapshot = {
      applied: adjustments.appliedAdjustments || [],
      attendance: attendanceInputs
        ? {
            basis: 'WORKING_DAYS',
            factor: attendanceInputs.prorationFactor,
            warnings: attendanceInputs.warnings,
            plDays: attendanceInputs.plDays ?? 0,
            slDays: attendanceInputs.slDays ?? 0,
            coDays: attendanceInputs.coDays ?? 0,
          }
        : null,
    };

    const payroll = await prismaClient.payrollRecord.create({
      data: {
        employeeId: profileId,
        salaryStructureId: salaryStructure.id,
        periodId: period ? period.id : null,
        month,
        year,
        status: 'DRAFT',
        grossEarnings,
        totalDeductions,
        netPay,
        preparedBy: reqUser.id,
        structureSnapshotJson: JSON.stringify(structureSnapshot),
        statutorySnapshotJson: JSON.stringify(statutorySnapshot),
        profileSnapshotJson: payrollProfile ? JSON.stringify(profileSnapshot) : null,
        adjustmentsJson: JSON.stringify(adjustmentsSnapshot),
        components: {
          create: components.map((c) => ({
            salaryComponentId: c.salaryComponentId,
            name: c.name,
            type: c.type,
            amount: c.amount,
            sortOrder: c.sortOrder,
          })),
        },
      },
      include: {
        components: { orderBy: { sortOrder: 'asc' } },
      },
    });

    if (attendanceInputs) {
      const createdSnapshot = await prismaClient.payrollInputSnapshot.create({ data: {
        payrollRecordId: payroll.id, totalCalendarDays: attendanceInputs.totalCalendarDays,
        workingDays: attendanceInputs.workingDays, presentDays: attendanceInputs.presentDays,
        paidLeaveDays: attendanceInputs.paidLeaveDays, unpaidLeaveDays: attendanceInputs.unpaidLeaveDays,
        lopDays: attendanceInputs.lopDays, halfDays: attendanceInputs.halfDays, prorationBasis: 'WORKING_DAYS',
        prorationFactor: attendanceInputs.prorationFactor, warningsJson: JSON.stringify(attendanceInputs.warnings),
      } });
      payroll.inputSnapshot = createdSnapshot;
    }

    // Freeze the per-record Professional Tax trace. writeTransaction is
    // idempotent per record (re-running a live DRAFT never duplicates it) and
    // never touches a finalized record's row.
    if (statutory.pt?.result) {
      const pt = statutory.pt.result;
      await ProfessionalTaxService.writeTransaction(prismaClient, {
        id: payroll.id,
        employeeId: payroll.employeeId,
        month,
        year,
      }, {
        stateCode: pt.stateCode,
        category: pt.category,
        taxableSalaryBasis: pt.taxableSalaryBasis,
        applicableSlabId: pt.applicableSlabId,
        ruleVersion: pt.ruleVersion,
        normalPT: pt.normalPT,
        februaryAdjustment: pt.februaryAdjustment,
        exemptionAmount: pt.exemptionAmount,
        finalPT: pt.finalPT,
        isExempt: pt.isExempt,
        exemptionStatus: pt.exemptionStatus,
        details: pt.details,
      });
    }

    logger.info(`Payroll created for employee ${employeeId} ${month}/${year} by ${reqUser.email}`);

    await this.writePayrollAudit(prismaClient, {
      payrollRecordId: payroll.id, actorId: reqUser.id, action: 'PAYROLL_CALCULATED',
      afterValue: { attendance: attendanceInputs, statutorySettings: statutory.appliedSettings, adjustments: adjustments.appliedAdjustments, grossEarnings, totalDeductions, netPay },
    });

    return this.formatPayrollRecord(payroll);
  }

  static async bulkCreatePayrolls(reqUser, { employeeIds = [], month, year, applyAttendanceProration = false }) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to create payroll.', 403);
    }
    if (!this.isValidMonthYear(month, year)) {
      throw new AppError(PayrollErrorCodes.INVALID_PERIOD, 'Invalid month or year.', 400);
    }

    const prismaClient = getPrisma();
    const period = await prismaClient.payrollPeriod.findFirst({
      where: { month, year, payrollGroup: null },
    });
    if (period && ['LOCKED', 'PAID'].includes(period.status)) {
      throw new AppError(PayrollErrorCodes.PAYROLL_LOCKED, 'This payroll period is locked and cannot be recalculated.', 409);
    }

    if (applyAttendanceProration) {
      await this.ensureAttendanceUpdatedForPeriod(prismaClient, Number(month), Number(year));
    }

    const skippableCodes = new Set([
      PayrollErrorCodes.SALARY_STRUCTURE_NOT_FOUND,
      PayrollErrorCodes.SALARY_STRUCTURE_INACTIVE,
      PayrollErrorCodes.PAYROLL_ALREADY_EXISTS,
      PayrollErrorCodes.PAYROLL_LOCKED,
    ]);

    const created = [];
    const skipped = [];
    for (const employeeId of employeeIds) {
      try {
        const payroll = await this.createPayroll(reqUser, {
          employeeId,
          month,
          year,
          applyAttendanceProration,
        });
        created.push(payroll);
      } catch (err) {
        if (err instanceof AppError && skippableCodes.has(err.code)) {
          skipped.push({ employeeId: String(employeeId), code: err.code, reason: err.message });
          continue;
        }
        throw err;
      }
    }

    return { created, skipped };
  }

  static async updatePayrollComponents(reqUser, payrollId, componentOverrides = [], { additions = [], removals = [] } = {}) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to modify payroll.', 403);
    }

    const prismaClient = getPrisma();
    const id = parseInt(payrollId, 10);

    const payroll = await prismaClient.payrollRecord.findUnique({
      where: { id },
      include: { components: true },
    });

    if (!payroll) {
      throw new AppError(PayrollErrorCodes.PAYROLL_NOT_FOUND, 'Payroll not found.', 404);
    }

    this.assertPayrollRecordMutable(payroll, 'modify');

    if (removals.length > 0) {
      const removalIds = removals.map((r) => Number(r)).filter((r) => Number.isFinite(r) && r > 0);
      if (removalIds.length > 0) {
        await prismaClient.payrollComponent.deleteMany({
          where: { payrollRecordId: id, id: { in: removalIds } },
        });
      }
    }

    for (const override of componentOverrides) {
      const component = payroll.components.find((c) => c.id === Number(override.id));
      if (!component) continue;
      const newAmount = override.amount !== undefined ? Number(override.amount) : Number(component.amount);
      await prismaClient.payrollComponent.update({
        where: { id: component.id },
        data: { amount: newAmount },
      });
    }

    if (additions.length > 0) {
      const maxSort = payroll.components.reduce((m, c) => Math.max(m, Number(c.sortOrder) || 0), 0);
      for (let i = 0; i < additions.length; i += 1) {
        const item = additions[i];
        await prismaClient.payrollComponent.create({
          data: {
            payrollRecordId: id,
            salaryComponentId: null,
            payheadCode: item.payheadCode ? String(item.payheadCode).trim().toUpperCase() : null,
            name: String(item.name).trim(),
            type: item.type === 'DEDUCTION' ? 'DEDUCTION' : 'EARNING',
            amount: Math.round((Number(item.amount) || 0) * 100) / 100,
            sortOrder: maxSort + 1 + i,
          },
        });
      }
    }

    const latestComponents = await prismaClient.payrollComponent.findMany({
      where: { payrollRecordId: id },
      orderBy: { sortOrder: 'asc' },
    });

    const grossEarnings = latestComponents
      .filter((c) => c.type === 'EARNING')
      .reduce((sum, c) => sum + Number(c.amount), 0);
    const totalDeductions = latestComponents
      .filter((c) => c.type === 'DEDUCTION')
      .reduce((sum, c) => sum + Number(c.amount), 0);

    const updated = await prismaClient.payrollRecord.update({
      where: { id },
      data: { grossEarnings, totalDeductions, netPay: grossEarnings - totalDeductions },
      include: { components: { orderBy: { sortOrder: 'asc' } } },
    });

    return this.formatPayrollRecord(updated);
  }

  static async submitForApproval(reqUser, payrollId) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to submit payroll.', 403);
    }

    const prismaClient = getPrisma();

    const payroll = await prismaClient.payrollRecord.findUnique({
      where: { id: parseInt(payrollId, 10) },
    });

    if (!payroll) {
      throw new AppError(PayrollErrorCodes.PAYROLL_NOT_FOUND, 'Payroll not found.', 404);
    }

    if (!['DRAFT', 'REJECTED'].includes(payroll.status)) {
      throw new AppError(PayrollErrorCodes.PAYROLL_APPROVAL_FAILED, 'Only draft or rejected payroll can be submitted.', 400);
    }

    const components = await prismaClient.payrollComponent.findMany({
      where: { payrollRecordId: parseInt(payrollId, 10) },
    });

    if (components.length === 0) {
      throw new AppError(PayrollErrorCodes.PAYROLL_NO_COMPONENTS, 'Payroll has no components.', 400);
    }

    const updated = await prismaClient.payrollRecord.update({
      where: { id: parseInt(payrollId, 10) },
      data: { status: 'PENDING_APPROVAL', submittedAt: new Date() },
      include: { components: { orderBy: { sortOrder: 'asc' } } },
    });

    logger.info(`Payroll ${payrollId} submitted for approval by ${reqUser.email}`);

    return this.formatPayrollRecord(updated);
  }

  static async approvePayroll(reqUser, payrollId, comment) {
    if (reqUser.role !== Role.SUPER_ADMIN) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'Only Super Admin can approve payroll.', 403);
    }

    const prismaClient = getPrisma();

    const payroll = await prismaClient.payrollRecord.findUnique({
      where: { id: parseInt(payrollId, 10) },
    });

    if (!payroll) {
      throw new AppError(PayrollErrorCodes.PAYROLL_NOT_FOUND, 'Payroll not found.', 404);
    }

    if (payroll.status !== 'PENDING_APPROVAL') {
      throw new AppError(PayrollErrorCodes.PAYROLL_APPROVAL_FAILED, 'Only pending payroll can be approved.', 400);
    }

    // Simplify-PT block: PT that could not be priced (gender / work state
    // missing at calculation) must not be approved — the 0 would understate a
    // statutory deduction. Reads the FROZEN snapshot, never recomputes, so
    // already-approved legacy records are unaffected.
    this.assertPTResolved(payroll);

    const updated = await prismaClient.payrollRecord.update({
      where: { id: parseInt(payrollId, 10) },
      data: {
        status: 'APPROVED',
        approvedBy: reqUser.id,
        approvedAt: new Date(),
        reviewComment: comment || null,
      },
      include: { components: { orderBy: { sortOrder: 'asc' } } },
    });

    await this.settleApprovedPayrollAdjustments(prismaClient, updated, reqUser.id);

    logger.info(`Payroll ${payrollId} approved by ${reqUser.email}`);

    return this.formatPayrollRecord(updated);
  }

  static async rejectPayroll(reqUser, payrollId, reason) {
    if (reqUser.role !== Role.SUPER_ADMIN) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'Only Super Admin can reject payroll.', 403);
    }

    if (!reason || !reason.trim()) {
      throw new AppError(PayrollErrorCodes.PAYROLL_REJECTION_FAILED, 'A rejection reason is required.', 400);
    }

    const prismaClient = getPrisma();

    const payroll = await prismaClient.payrollRecord.findUnique({
      where: { id: parseInt(payrollId, 10) },
    });

    if (!payroll) {
      throw new AppError(PayrollErrorCodes.PAYROLL_NOT_FOUND, 'Payroll not found.', 404);
    }

    if (payroll.status !== 'PENDING_APPROVAL') {
      throw new AppError(PayrollErrorCodes.PAYROLL_REJECTION_FAILED, 'Only pending payroll can be rejected.', 400);
    }

    const updated = await prismaClient.payrollRecord.update({
      where: { id: parseInt(payrollId, 10) },
      data: {
        status: 'REJECTED',
        approvedBy: reqUser.id,
        approvedAt: new Date(),
        rejectionReason: reason.trim(),
      },
      include: { components: { orderBy: { sortOrder: 'asc' } } },
    });

    logger.info(`Payroll ${payrollId} rejected by ${reqUser.email}`);

    return this.formatPayrollRecord(updated);
  }

  /**
   * Simplify-PT block: a payroll record whose FROZEN snapshot shows PT was
   * skipped because the employee's gender (or work state) was missing cannot
   * be approved or produce a payslip — the 0 PT would understate the
   * statutory deduction. The snapshot is the source of truth (not a
   * re-computation), so already-finalized legacy records are unaffected.
   * @returns the skip reason when blocked info must be surfaced, else null.
   */
  static ptBlockReason(payroll) {
    if (!payroll?.statutorySnapshotJson) return null;
    let snap;
    try { snap = JSON.parse(payroll.statutorySnapshotJson); } catch { return null; }
    const pt = snap?.professionalTax;
    if (pt && pt.skipped && ['NO_CATEGORY', 'NO_STATE'].includes(pt.skipReason)) return pt.skipReason;
    return null;
  }

  static assertPTResolved(payroll) {
    const reason = this.ptBlockReason(payroll);
    if (!reason) return;
    const message = reason === 'NO_CATEGORY'
      ? 'Gender missing — PT cannot be calculated. Set the employee\'s Gender in Personal Information and recalculate before approval.'
      : 'Work state missing — PT cannot be calculated. Set the work state (or the company default) and recalculate before approval.';
    throw new AppError(PayrollErrorCodes.PT_NOT_CALCULATED, message, 409);
  }

  // ---- Record-level lock / unlock / paid (checklist: make calculations immutable) ----

  // A record may only be modified while it is still in a pre-approval state.
  // APPROVED records are frozen; LOCKED/PAID records are frozen and require an
  // authorized unlock (at the period level) before any correction.
  static assertPayrollRecordMutable(payroll, action) {
    if (['LOCKED', 'PAID'].includes(payroll.status)) {
      throw new AppError(PayrollErrorCodes.PAYROLL_LOCKED,
        `This payroll is ${payroll.status.toLowerCase()} and immutable. Unlock the payroll period and create a correction record to ${action}.`, 409);
    }
    if (payroll.status === 'PENDING_APPROVAL') {
      throw new AppError(PayrollErrorCodes.PAYROLL_LOCKED, 'Payroll submitted for approval cannot be modified.', 409);
    }
    if (payroll.status === 'APPROVED') {
      throw new AppError(PayrollErrorCodes.PAYROLL_LOCKED, 'Approved payroll cannot be modified.', 409);
    }
  }

  // Freeze a single record at APPROVED: its component values and the
  // structure/statutory/profile/adjustment snapshots captured at calculation
  // time become the immutable source of record.
  static async lockPayroll(reqUser, payrollId) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'Only HR Admin or Super Admin can lock a payroll record.', 403);
    }
    const prismaClient = getPrisma();
    const payroll = await prismaClient.payrollRecord.findUnique({ where: { id: Number(payrollId) } });
    if (!payroll) throw new AppError(PayrollErrorCodes.PAYROLL_NOT_FOUND, 'Payroll record not found.', 404);
    if (payroll.status !== 'APPROVED') {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Only approved payroll records can be locked.', 409);
    }
    if (payroll.lockedAt) throw new AppError(PayrollErrorCodes.PAYROLL_LOCKED, 'Payroll record is already locked.', 409);
    const now = new Date();
    const updated = await prismaClient.payrollRecord.update({
      where: { id: payroll.id },
      data: { lockedAt: now, lockedBy: Number(reqUser.id) },
    });
    await this.writePayrollAudit(prismaClient, {
      payrollRecordId: payroll.id, actorId: reqUser.id,
      action: 'PAYROLL_LOCKED', beforeValue: payroll, afterValue: updated,
    });
    return this.formatPayrollRecord(updated);
  }

  // Authorized unlock of an APPROVED / LOCKED record back to DRAFT, with a
  // mandatory reason, so HR Admin can edit/recalculate and re-submit through
  // the full approval cycle again.
  static async unlockPayroll(reqUser, payrollId, reason) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'Only HR Admin or Super Admin can unlock a payroll record.', 403);
    }
    if (!reason || !reason.trim()) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'A correction reason is required to unlock an approved payroll record.', 400);
    }
    const prismaClient = getPrisma();
    const payroll = await prismaClient.payrollRecord.findUnique({ where: { id: Number(payrollId) } });
    if (!payroll) throw new AppError(PayrollErrorCodes.PAYROLL_NOT_FOUND, 'Payroll record not found.', 404);
    if (payroll.status !== 'APPROVED') {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Only an approved payroll record can be unlocked for revision.', 409);
    }
    if (payroll.paidAt) {
      throw new AppError(PayrollErrorCodes.PAYROLL_LOCKED, 'Paid payroll records cannot be unlocked.', 409);
    }
    const updated = await prismaClient.payrollRecord.update({
      where: { id: payroll.id },
      data: {
        status: 'DRAFT',
        lockedAt: null,
        lockedBy: null,
        approvedAt: null,
        approvedBy: null,
        rejectionReason: null,
      },
      include: { components: { orderBy: { sortOrder: 'asc' } } },
    });
    await this.writePayrollAudit(prismaClient, {
      payrollRecordId: payroll.id, actorId: reqUser.id,
      action: 'PAYROLL_UNLOCKED', reason: reason.trim(),
      beforeValue: { status: payroll.status, lockedAt: payroll.lockedAt, approvedAt: payroll.approvedAt },
      afterValue: updated,
    });
    return this.formatPayrollRecord(updated);
  }

  // Mark a locked record as paid. Loans/advances/reimbursements are settled
  // exactly once at approval; PAID only records the disbursement moment.
  static async markPayrollPaid(reqUser, payrollId) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'Only HR Admin or Super Admin can mark a payroll record as paid.', 403);
    }
    const prismaClient = getPrisma();
    const payroll = await prismaClient.payrollRecord.findUnique({ where: { id: Number(payrollId) } });
    if (!payroll) throw new AppError(PayrollErrorCodes.PAYROLL_NOT_FOUND, 'Payroll record not found.', 404);
    if (payroll.status !== 'APPROVED' || !payroll.lockedAt) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Only a locked, approved payroll record can be marked paid.', 409);
    }
    if (payroll.paidAt) throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Payroll record is already marked paid.', 409);
    const updated = await prismaClient.payrollRecord.update({
      where: { id: payroll.id },
      data: { paidAt: new Date() },
    });
    await this.writePayrollAudit(prismaClient, {
      payrollRecordId: payroll.id, actorId: reqUser.id,
      action: 'PAYROLL_PAID', beforeValue: payroll, afterValue: updated,
    });
    // Auto-generate the employee's payslip when salary is marked Paid.
    try {
      await prismaClient.payslip.upsert({
        where: { payrollRecordId: payroll.id },
        create: {
          payrollRecordId: payroll.id,
          employeeId: payroll.employeeId,
          month: payroll.month,
          year: payroll.year,
          pdfPath: null,
          generatedBy: Number(reqUser.id),
        },
        update: {},
      });
    } catch { /* best effort */ }
    return this.formatPayrollRecord(updated);
  }

  // ---- One-time adjustments (bonuses, incentives, arrears, advances) ----

  static async listOneTimeAdjustments(reqUser, { employeeId, status } = {}) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view payroll adjustments.', 403);
    }
    const where = {};
    if (employeeId) where.employeeId = Number(employeeId);
    if (status === 'APPLIED') where.payrollRecordId = { not: null };
    if (status === 'PENDING') where.payrollRecordId = null;
    return getPrisma().payrollOneTimeAdjustment.findMany({ where, orderBy: { createdAt: 'desc' } });
  }

  static async createOneTimeAdjustment(reqUser, data) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to create payroll adjustments.', 403);
    }
    const employeeId = Number(data.employeeId);
    if (!employeeId) throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'employeeId is required.', 400);
    const type = String(data.type || '').toUpperCase();
    const allowedTypes = ['ONE_TIME_EARNING', 'ONE_TIME_DEDUCTION', 'BONUS', 'INCENTIVE', 'ARREARS', 'SALARY_ADVANCE'];
    if (!allowedTypes.includes(type)) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, `type must be one of: ${allowedTypes.join(', ')}.`, 400);
    }
    const amount = Number(data.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'amount must be a positive number.', 400);
    }
    const prismaClient = getPrisma();
    const employee = await prismaClient.employeeProfile.findUnique({ where: { id: employeeId }, select: { id: true } });
    if (!employee) throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found.', 404);
    const created = await prismaClient.payrollOneTimeAdjustment.create({
      data: {
        employeeId,
        type,
        amount,
        reason: data.reason ? String(data.reason).slice(0, 500) : null,
        approvedBy: Number(reqUser.id),
      },
    });
    await this.writePayrollAudit(prismaClient, { actorId: reqUser.id, action: 'ONE_TIME_ADJUSTMENT_CREATED', afterValue: created });
    return created;
  }

  static async getPayroll(reqUser, payrollId) {
    const prismaClient = getPrisma();

    const payroll = await prismaClient.payrollRecord.findUnique({
      where: { id: parseInt(payrollId, 10) },
      include: { components: { orderBy: { sortOrder: 'asc' } } },
    });

    if (!payroll) {
      throw new AppError(PayrollErrorCodes.PAYROLL_NOT_FOUND, 'Payroll not found.', 404);
    }

    await this.authorizePayrollAccess(reqUser, payroll);

    return this.formatPayrollRecord(payroll);
  }

  static async listPayrolls(reqUser, filters = {}) {
    const prismaClient = getPrisma();
    const {
      page = 1,
      employeeId,
      month,
      year,
      status,
      departmentId,
      search = '',
    } = filters;

    const where = {};

    if (status) {
      where.status = status;
    }
    if (month) {
      where.month = month;
    }
    if (year) {
      where.year = year;
    }

    // Resolve employeeId from search/department filter before querying payrolls
    let resolvedEmployeeIds;
    if (search || departmentId) {
      const employeeWhere = {};
      if (departmentId) {
        employeeWhere.departmentId = departmentId;
      }
      if (search) {
        employeeWhere.OR = [
          { employeeCode: { contains: search } },
          { firstName: { contains: search } },
          { lastName: { contains: search } },
        ];
      }
      const matchingEmployees = await prismaClient.employeeProfile.findMany({
        where: employeeWhere,
        select: { id: true },
      });
      resolvedEmployeeIds = matchingEmployees.map((e) => e.id);
      if (resolvedEmployeeIds.length === 0) {
        return { payrolls: [], pagination: { page: 1, pages: 1, total: 0 } };
      }
    }

    if (employeeId) {
      where.employeeId = employeeId;
    } else if (resolvedEmployeeIds) {
      where.employeeId = { in: resolvedEmployeeIds };
    }

    // Employees filter by role
    if (reqUser.role === Role.EMPLOYEE) {
      const profile = await this.getEmployeeProfileId(reqUser.id);
      if (!profile) {
        return { payrolls: [], pagination: { page: 1, pages: 1, total: 0 } };
      }
      where.employeeId = profile.id;
    }

    const skip = (page - 1) * PAGE_SIZE;

    const [payrolls, total] = await Promise.all([
      prismaClient.payrollRecord.findMany({
        where,
        skip,
        take: PAGE_SIZE,
        orderBy: [{ year: 'desc' }, { month: 'desc' }],
        include: {
          components: { orderBy: { sortOrder: 'asc' } },
          inputSnapshot: true,
        },
      }),
      prismaClient.payrollRecord.count({ where }),
    ]);

    const pages = Math.ceil(total / PAGE_SIZE) || 1;

    const empIds = [...new Set(payrolls.map((p) => p.employeeId))];
    const profiles = empIds.length
      ? await prismaClient.employeeProfile.findMany({
          where: { id: { in: empIds } },
          select: { id: true, employeeCode: true, firstName: true, lastName: true },
        })
      : [];
    const byProfileId = new Map(profiles.map((p) => [p.id, p]));

    return {
      payrolls: payrolls.map((p) => {
        const emp = byProfileId.get(p.employeeId);
        return {
          ...this.formatPayrollRecord(p),
          employeeCode: emp?.employeeCode || '',
          employeeName: emp ? `${emp.firstName || ''} ${emp.lastName || ''}`.trim() : '',
        };
      }),
      pagination: { page, pages, total },
    };
  }

  static async deleteDraftPayroll(reqUser, payrollId) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to delete payroll records.', 403);
    }
    const prismaClient = getPrisma();
    const id = parseInt(payrollId, 10);
    const existing = await prismaClient.payrollRecord.findUnique({ where: { id } });
    if (!existing) {
      throw new AppError(PayrollErrorCodes.PAYROLL_NOT_FOUND, 'Payroll record not found.', 404);
    }
    if (!['DRAFT', 'REJECTED'].includes(existing.status)) {
      throw new AppError(AppErrorCodes.CONFLICT, 'Only DRAFT or REJECTED payroll records can be deleted.', 409);
    }
    await prismaClient.payrollRecord.delete({ where: { id } });
    logger.info(`Draft payroll ${id} deleted by ${reqUser.email}`);
    return { id: String(id), deleted: true };
  }

  static async recalculateDraftPayroll(reqUser, payrollId, options = {}) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to recalculate payroll.', 403);
    }
    const prismaClient = getPrisma();
    const id = parseInt(payrollId, 10);
    const existing = await prismaClient.payrollRecord.findUnique({ where: { id } });
    if (!existing) {
      throw new AppError(PayrollErrorCodes.PAYROLL_NOT_FOUND, 'Payroll record not found.', 404);
    }
    if (!['DRAFT', 'REJECTED'].includes(existing.status)) {
      throw new AppError(AppErrorCodes.CONFLICT, 'Only DRAFT or REJECTED payroll records can be recalculated.', 409);
    }
    await prismaClient.payrollRecord.delete({ where: { id } });
    return this.createPayroll(reqUser, {
      employeeId: existing.employeeId,
      month: existing.month,
      year: existing.year,
      applyAttendanceProration: true,
      overrideLopDays: options?.overrideLopDays,
    });
  }

  // ---- Payslips ----

  static async generatePayslip(reqUser, payrollId) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to generate payslips.', 403);
    }

    const prismaClient = getPrisma();

    const parsedId = parseInt(payrollId, 10);
    const payroll = await prismaClient.payrollRecord.findUnique({
      where: { id: parsedId },
    });

    if (!payroll) {
      throw new AppError(PayrollErrorCodes.PAYROLL_NOT_FOUND, 'Payroll not found.', 404);
    }

    if (!['APPROVED', 'LOCKED', 'PAID'].includes(payroll.status)) {
      throw new AppError(PayrollErrorCodes.PAYROLL_NOT_APPROVED, 'Only approved, locked, or paid payroll can have a payslip generated.', 400);
    }

    // Simplify-PT block: no payslip when PT could not be priced.
    this.assertPTResolved(payroll);

    const existingPayslip = await prismaClient.payslip.findUnique({
      where: { payrollRecordId: parsedId },
    });

    if (existingPayslip) {
      throw new AppError(PayrollErrorCodes.PAYSLIP_ALREADY_EXISTS, 'Payslip already exists for this payroll.', 409);
    }

    const payslip = await prismaClient.payslip.create({
      data: {
        payrollRecordId: parsedId,
        employeeId: payroll.employeeId,
        month: payroll.month,
        year: payroll.year,
        pdfPath: null,
        generatedBy: reqUser.id,
      },
    });

    logger.info(`Payslip generated for payroll ${payrollId} by ${reqUser.email}`);
    void NotificationService.notifyEmployee({
      profileId: payroll.employeeId,
      title: `Payslip Ready (${payroll.month}/${payroll.year})`,
      message: `Your salary slip for ${payroll.month}/${payroll.year} is now available to download.`,
      type: 'PAYSLIP',
      link: '/employee/payslips',
    });

    return {
      id: payslip.id,
      payrollRecordId: payslip.payrollRecordId,
      employeeId: payslip.employeeId,
      month: payslip.month,
      year: payslip.year,
      generatedBy: payslip.generatedBy,
      generatedAt: payslip.generatedAt,
    };
  }

  static async getPayslip(reqUser, payslipId) {
    const prismaClient = getPrisma();

    const payslip = await prismaClient.payslip.findUnique({
      where: { id: parseInt(payslipId, 10) },
      include: {
        payrollRecord: {
          include: {
          components: { orderBy: { sortOrder: 'asc' } },
          inputSnapshot: true,
        },
        },
      },
    });

    if (!payslip) {
      throw new AppError(PayrollErrorCodes.PAYSLIP_NOT_FOUND, 'Payslip not found.', 404);
    }

    await this.authorizePayrollAccess(reqUser, payslip.payrollRecord);

    return this.formatPayslip(payslip);
  }

  static async ensurePayslipsForEmployee(prismaClient, profileId, month, year) {
    try {
      const where = {
        employeeId: profileId,
        status: { in: ['APPROVED', 'LOCKED', 'PAID'] },
        payslip: null,
      };
      if (month) where.month = Number(month);
      if (year) where.year = Number(year);
      const missing = await prismaClient.payrollRecord.findMany({
        where,
        select: { id: true, employeeId: true, month: true, year: true, approvedBy: true, preparedBy: true },
      });
      for (const rec of missing) {
        await prismaClient.payslip.create({
          data: {
            payrollRecordId: rec.id,
            employeeId: rec.employeeId,
            month: rec.month,
            year: rec.year,
            pdfPath: null,
            generatedBy: Number(rec.approvedBy || rec.preparedBy || 1),
          },
        }).catch(() => {});
      }
    } catch { /* best effort */ }
  }

  static async getMyPayslip(reqUser, month, year) {
    const profile = await this.getEmployeeProfileId(reqUser.id);
    if (!profile) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee profile not found.', 404);
    }

    const prismaClient = getPrisma();
    await this.ensurePayslipsForEmployee(prismaClient, profile.id, month, year);

    const payslip = await prismaClient.payslip.findFirst({
      where: { employeeId: profile.id, month, year },
      include: {
        payrollRecord: {
          include: {
          components: { orderBy: { sortOrder: 'asc' } },
          inputSnapshot: true,
        },
        },
      },
    });

    if (!payslip) {
      throw new AppError(PayrollErrorCodes.PAYSLIP_NOT_FOUND, 'Payslip not found for this period.', 404);
    }

    const employeeInfo = await this.getEmployeeQuickViewInfo(prismaClient, profile.id);
    return {
      ...this.formatPayslip(payslip),
      employeeInfo,
    };
  }

  static async getEmployeeQuickViewInfo(prismaClient, profileId) {
    const [profile, statutory] = await Promise.all([
      prismaClient.employeeProfile.findUnique({
        where: { id: profileId },
        select: { id: true, userId: true, employeeCode: true, firstName: true, lastName: true },
      }),
      prismaClient.employeePayrollProfile?.findUnique
        ? prismaClient.employeePayrollProfile.findUnique({
            where: { employeeId: profileId },
            select: { bankName: true, bankAccountMasked: true, workLocation: true },
          }).catch(() => null)
        : null,
    ]);
    let bankName = statutory?.bankName || null;
    let accountNumber = statutory?.bankAccountMasked || null;
    if (profile?.userId != null && (!bankName || !accountNumber) && prismaClient.$queryRawUnsafe) {
      const legacy = await prismaClient.employee.findUnique({
        where: { userId: profile.userId },
        select: { id: true },
      }).catch(() => null);
      if (legacy?.id != null) {
        const bankRows = await prismaClient.$queryRawUnsafe(
          'SELECT bankName, accountNumber FROM payout_details WHERE employeeId = ? LIMIT 1',
          Number(legacy.id)
        ).catch(() => []);
        if (bankRows && bankRows.length) {
          bankName = bankName || bankRows[0].bankName || null;
          accountNumber = accountNumber || bankRows[0].accountNumber || null;
        }
      }
    }
    return {
      employeeCode: profile?.employeeCode || null,
      employeeName: profile ? `${profile.firstName || ''} ${profile.lastName || ''}`.trim() : null,
      bankName,
      accountNumber,
      workLocation: statutory?.workLocation || null,
    };
  }

  static async listMyPayslips(reqUser) {
    const profile = await this.getEmployeeProfileId(reqUser.id);
    if (!profile) {
      return { payslips: [] };
    }

    const prismaClient = getPrisma();
    await this.ensurePayslipsForEmployee(prismaClient, profile.id);

    const [payslips, employeeInfo] = await Promise.all([
      prismaClient.payslip.findMany({
        where: { employeeId: profile.id },
        orderBy: [{ year: 'desc' }, { month: 'desc' }],
        include: {
          payrollRecord: {
            select: {
              employeeId: true,
              status: true,
              grossEarnings: true,
              totalDeductions: true,
              netPay: true,
              components: { orderBy: { sortOrder: 'asc' } },
            },
          },
        },
      }),
      this.getEmployeeQuickViewInfo(prismaClient, profile.id),
    ]);

    return {
      payslips: payslips.map((p) => ({
        ...this.formatPayslip(p),
        employeeInfo,
      })),
    };
  }

  static async listPayslips(reqUser, { month, year } = {}) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view payslips.', 403);
    }
    const prismaClient = getPrisma();
    const where = {};
    if (month) where.month = Number(month);
    if (year) where.year = Number(year);

    const payslips = await prismaClient.payslip.findMany({
      where,
      orderBy: [{ year: 'desc' }, { month: 'desc' }, { id: 'desc' }],
      include: {
        payrollRecord: {
          include: {
          components: { orderBy: { sortOrder: 'asc' } },
          inputSnapshot: true,
        },
        },
      },
    });

    const empIds = [...new Set(payslips.map((p) => p.employeeId))];
    const profiles = empIds.length
      ? await prismaClient.employeeProfile.findMany({
          where: { id: { in: empIds } },
          select: { id: true, employeeCode: true, firstName: true, lastName: true },
        })
      : [];
    const byProfileId = new Map(profiles.map((p) => [p.id, p]));

    return payslips.map((p) => {
      const emp = byProfileId.get(p.employeeId);
      return {
        ...this.formatPayslip(p),
        employeeCode: emp?.employeeCode || '',
        employeeName: emp ? `${emp.firstName || ''} ${emp.lastName || ''}`.trim() : '',
      };
    });
  }

  static async bulkGeneratePayslipsByPeriod(reqUser, { month, year }) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to generate payslips.', 403);
    }
    const m = Number(month);
    const y = Number(year);
    if (!m || !y) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Month and year are required.', 400);
    }
    const prismaClient = getPrisma();
    const records = await prismaClient.payrollRecord.findMany({
      where: { month: m, year: y, status: { in: ['APPROVED', 'LOCKED', 'PAID'] } },
      include: { payslip: true },
    });

    let generated = 0;
    let skipped = 0;
    const errors = [];
    for (const rec of records) {
      if (rec.payslip) {
        skipped += 1;
        continue;
      }
      try {
        this.assertPTResolved(rec);
        await prismaClient.payslip.create({
          data: {
            payrollRecordId: rec.id,
            employeeId: rec.employeeId,
            month: rec.month,
            year: rec.year,
            pdfPath: null,
            generatedBy: reqUser.id,
          },
        });
        generated += 1;
        void NotificationService.notifyEmployee({
          profileId: rec.employeeId,
          title: `Payslip Ready (${rec.month}/${rec.year})`,
          message: `Your salary slip for ${rec.month}/${rec.year} is now available to download.`,
          type: 'PAYSLIP',
          link: '/employee/payslips',
        });
      } catch (err) {
        errors.push({ payrollRecordId: rec.id, message: err.message });
      }
    }
    logger.info(`Bulk payslips generated for ${m}/${y}: generated=${generated}, skipped=${skipped}, errors=${errors.length}`);
    return { month: m, year: y, totalEligible: records.length, generated, skipped, errors };
  }

  // ---- PDF Payslip Generation ----

  static async getPayslipPDF(reqUser, payslipId) {
    const prismaClient = getPrisma();

    // Load payslip with its payroll record and components
    const payslip = await prismaClient.payslip.findUnique({
      where: { id: parseInt(payslipId, 10) },
      include: {
        payrollRecord: {
          include: {
          components: { orderBy: { sortOrder: 'asc' } },
          inputSnapshot: true,
        },
        },
      },
    });

    if (!payslip) {
      throw new AppError(PayrollErrorCodes.PAYSLIP_NOT_FOUND, 'Payslip not found.', 404);
    }

    const payroll = payslip.payrollRecord;

    // Approved, Locked, and Paid payrolls produce downloadable payslips
    if (!['APPROVED', 'LOCKED', 'PAID'].includes(payroll.status)) {
      throw new AppError(
        PayrollErrorCodes.PAYROLL_NOT_APPROVED,
        'Payslip is not available for download. Only approved, locked, or paid payroll records can be downloaded.',
        400
      );
    }

    // Simplify-PT block: a payslip must never ship with an un-priced PT
    // (gender missing at calculation) — the frozen snapshot is the source
    // of truth, so legacy records that predate this gate are unaffected.
    this.assertPTResolved(payroll);

    // The current month's payroll is still in progress: employees cannot
    // download it yet (the completed months — last 6 at least — remain
    // available). HR keeps full download access for reconciliation.
    if (reqUser.role === Role.EMPLOYEE) {
      const now = new Date();
      if (Number(payroll.month) === now.getMonth() + 1 && Number(payroll.year) === now.getFullYear()) {
        throw new AppError(
          PayrollErrorCodes.INVALID_PERIOD,
          "The current month's payslip is not available yet. Completed months (at least the last 6) remain downloadable.",
          400
        );
      }
    }

    // Reuse existing authorization (covers all four roles)
    await this.authorizePayrollAccess(reqUser, payroll);

    // Load employee profile for display fields. Department/designation are
    // scalar foreign keys on EmployeeProfile (no Prisma relations), so their
    // names are resolved with separate lookups — an invalid `include` on those
    // fields would make the generated client throw and 500 every PDF download.
    const profile = await prismaClient.employeeProfile.findUnique({
      where: { id: payroll.employeeId },
    });
    const departmentRow = profile?.departmentId
      ? await prismaClient.department.findUnique({ where: { id: profile.departmentId } })
      : null;
    const designationRow = profile?.designationId
      ? await prismaClient.designation.findUnique({ where: { id: profile.designationId } })
      : null;

    // Build component arrays (do NOT recalculate — use stored snapshot)
    const earnings = payroll.components
      .filter((c) => c.type === 'EARNING')
      .map((c) => ({
        name: c.name,
        amount: Number(c.amount),
      }));

    const deductions = payroll.components
      .filter((c) => c.type === 'DEDUCTION')
      .map((c) => ({
        name: c.name,
        amount: Number(c.amount),
      }));

    // Reference-only employer contributions (not deducted from net pay).
    // Statutory v3 stores them as MEMO-type payroll components (the engine's
    // exact numbers, inside CTC) — read those when present. Legacy records
    // (pre-v3) have no MEMO rows, so fall back to mirroring the employee
    // deduction.
    const memoRows = (payroll.components || []).filter((c) => c.type === 'MEMO');
    const employerContributions = memoRows.length
      ? memoRows.map((c) => ({ name: c.name, amount: Number(c.amount) }))
      : (() => {
        const legacy = [];
        const pfEmp = deductions.find((d) => /PF|PROVIDENT/i.test(d.name));
        if (pfEmp) legacy.push({ name: 'Provident Fund (Employer)', amount: pfEmp.amount });
        const esiEmp = deductions.find((d) => /ESI|ESIC/i.test(d.name));
        if (esiEmp) {
          // 0.75% employee vs 3.25% employer -> employer ≈ 4.33x the employee share
          legacy.push({ name: 'ESI (Employer)', amount: Math.round(Number(esiEmp.amount) * (3.25 / 0.75) * 100) / 100 });
        }
        return legacy;
      })();

    // The configured PF/ESIC computation notes to print at the foot of the slip.
    const ruleRow = await prismaClient.payrollRule.findFirst({ select: { notes: true } }).catch(() => null);
    const rulesNotes = ruleRow ? String(ruleRow.notes || '') : '';

    // Date of joining + designation/department fallback + statutory/bank details + attendance snapshot
    let dateOfJoining = null;
    let legacyEmployeeId = null;
    let legacyDesignation = null;
    let legacyDepartment = null;
    if (profile?.userId != null) {
      const legacyEmployee = await prismaClient.employee.findUnique({
        where: { userId: profile.userId },
        select: { id: true, joiningDate: true, designation: true, departmentText: true, departmentId: true },
      }).catch(() => null);
      if (legacyEmployee) {
        dateOfJoining = legacyEmployee.joiningDate;
        legacyEmployeeId = legacyEmployee.id;
        legacyDesignation = legacyEmployee.designation || null;
        legacyDepartment = legacyEmployee.departmentText || null;
        if (!legacyDepartment && legacyEmployee.departmentId) {
          const legDept = await prismaClient.department.findUnique({ where: { id: legacyEmployee.departmentId } }).catch(() => null);
          legacyDepartment = legDept?.name || null;
        }
      }
    }

    const statutoryProfile = prismaClient.employeePayrollProfile?.findUnique
      ? await prismaClient.employeePayrollProfile.findUnique({
          where: { employeeId: payroll.employeeId },
          select: { uan: true, esicNumber: true, pan: true, workLocation: true, bankName: true, bankAccountMasked: true },
        }).catch(() => null)
      : null;

    let bankName = statutoryProfile?.bankName || null;
    let accountNumber = statutoryProfile?.bankAccountMasked || null;
    if (prismaClient.$queryRawUnsafe) {
      const ids = [Number(payroll.employeeId), legacyEmployeeId != null ? Number(legacyEmployeeId) : -1].filter((v) => v > 0);
      if (ids.length) {
        const placeholders = ids.map(() => '?').join(',');
        const bankRows = await prismaClient.$queryRawUnsafe(
          `SELECT bankName, accountNumber FROM payout_details WHERE employeeId IN (${placeholders}) LIMIT 1`,
          ...ids
        ).catch(() => []);
        if (bankRows && bankRows.length) {
          bankName = bankRows[0].bankName || bankName || null;
          accountNumber = bankRows[0].accountNumber || accountNumber || null;
        }
      }
    }

    let workedDays = null;
    let lopDays = null;
    if (payroll.inputSnapshot) {
      if (payroll.inputSnapshot.presentDays != null) workedDays = Number(payroll.inputSnapshot.presentDays);
      if (payroll.inputSnapshot.lopDays != null) lopDays = Number(payroll.inputSnapshot.lopDays);
    }
    if ((workedDays === null || lopDays === null) && payroll.attendanceSnapshotJson) {
      try {
        const snap = JSON.parse(payroll.attendanceSnapshotJson);
        if (workedDays === null) {
          if (snap.paidDays != null) workedDays = snap.paidDays;
          else if (snap.presentDays != null) workedDays = snap.presentDays;
        }
        if (lopDays === null) {
          if (snap.lopDays != null) lopDays = snap.lopDays;
          else if (snap.unpaidDays != null) lopDays = snap.unpaidDays;
        }
      } catch { /* ignore malformed snapshot */ }
    }

    const pdfBuffer = await generatePayslipPDF({
      employeeCode: profile?.employeeCode || '—',
      employeeName: profile
        ? (profile.firstName?.trim() || profile.lastName?.trim())
          ? `${profile.firstName} ${profile.lastName}`.trim()
          : '—'
        : '—',
      department: departmentRow?.name || legacyDepartment || undefined,
      designation: designationRow?.name || legacyDesignation || undefined,
      workLocation: statutoryProfile?.workLocation || undefined,
      month: payroll.month,
      year: payroll.year,
      grossEarnings: payroll.grossEarnings,
      totalDeductions: payroll.totalDeductions,
      netPay: payroll.netPay,
      earnings,
      deductions,
      employerContributions,
      workedDays,
      lopDays,
      dateOfJoining,
      uan: statutoryProfile?.uan || null,
      esicNumber: statutoryProfile?.esicNumber || null,
      pan: statutoryProfile?.pan || null,
      bankName,
      accountNumber,
      notes: rulesNotes,
      payslipGeneratedAt: payslip.generatedAt,
    });

    return {
      pdfBuffer,
      filename: getPayslipFilename(profile?.employeeCode, payroll.month, payroll.year),
    };
  }

  // ---- Indian SME Compliance & Payout Exports (Bank Transfer / PF ECR / ESIC Challan) ----

  static csvEscape(v) {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  static async exportBankTransferSheet(reqUser, { month, year }) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to export bank transfer sheets.', 403);
    }
    const m = Number(month);
    const y = Number(year);
    if (!m || !y) throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Month and year are required.', 400);

    const prismaClient = getPrisma();
    const records = await prismaClient.payrollRecord.findMany({
      where: { month: m, year: y, status: { in: ['APPROVED', 'LOCKED', 'PAID'] } },
      orderBy: { id: 'asc' },
    });

    const empIds = [...new Set(records.map((r) => r.employeeId))];
    const profiles = empIds.length
      ? await prismaClient.employeeProfile.findMany({
          where: { id: { in: empIds } },
          select: { id: true, userId: true, employeeCode: true, firstName: true, lastName: true },
        })
      : [];
    const byProfileId = new Map(profiles.map((p) => [p.id, p]));

    const userIds = profiles.map((p) => p.userId).filter((u) => u != null);
    const legacyEmps = userIds.length
      ? await prismaClient.employee.findMany({ where: { userId: { in: userIds } }, select: { id: true, userId: true } })
      : [];
    const empIdByUserId = new Map(legacyEmps.map((e) => [e.userId, e.id]));

    const bankByLegacyEmpId = new Map();
    if (legacyEmps.length) {
      const bankRows = await prismaClient.$queryRawUnsafe(
        `SELECT employeeId, bankName, accountNumber FROM payout_details WHERE employeeId IN (${legacyEmps.map(() => '?').join(',')})`,
        ...legacyEmps.map((e) => Number(e.id))
      ).catch(() => []);
      for (const b of bankRows) bankByLegacyEmpId.set(Number(b.employeeId), b);
    }

    const header = ['Employee Code', 'Employee Name', 'Bank Name', 'Account Number', 'Net Pay (INR)', 'Period', 'Payroll Status'];
    const lines = [header.map(this.csvEscape).join(',')];
    for (const r of records) {
      const p = byProfileId.get(r.employeeId);
      const legacyId = p ? empIdByUserId.get(p.userId) : null;
      const bank = legacyId ? bankByLegacyEmpId.get(Number(legacyId)) : null;
      const name = p ? `${p.firstName || ''} ${p.lastName || ''}`.trim() : '';
      lines.push([
        p?.employeeCode || '',
        name,
        bank?.bankName || '',
        bank?.accountNumber ? `'${bank.accountNumber}` : '',
        Number(r.netPay || 0).toFixed(2),
        `${String(m).padStart(2, '0')}/${y}`,
        r.status,
      ].map(this.csvEscape).join(','));
    }
    return {
      csv: lines.join('\r\n'),
      filename: `Bank-Transfer-${y}-${String(m).padStart(2, '0')}.csv`,
    };
  }

  static async exportPfEcr(reqUser, { month, year }) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to export PF ECR.', 403);
    }
    const m = Number(month);
    const y = Number(year);
    if (!m || !y) throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Month and year are required.', 400);

    const prismaClient = getPrisma();
    const records = await prismaClient.payrollRecord.findMany({
      where: { month: m, year: y, status: { in: ['APPROVED', 'LOCKED', 'PAID'] } },
      include: { components: true },
      orderBy: { id: 'asc' },
    });

    const empIds = [...new Set(records.map((r) => r.employeeId))];
    const [profiles, payrollProfiles] = await Promise.all([
      empIds.length
        ? prismaClient.employeeProfile.findMany({ where: { id: { in: empIds } }, select: { id: true, employeeCode: true, firstName: true, lastName: true } })
        : [],
      empIds.length
        ? prismaClient.employeePayrollProfile.findMany({ where: { employeeId: { in: empIds } }, select: { employeeId: true, uan: true } })
        : [],
    ]);
    const byProfileId = new Map(profiles.map((p) => [p.id, p]));
    const uanByProfileId = new Map(payrollProfiles.map((p) => [p.employeeId, p.uan || '']));

    const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const header = ['UAN', 'Employee Code', 'Employee Name', 'Gross Wages', 'EPF Wages', 'EPS Wages', 'Employee PF (12%)', 'Employer EPS (8.33%)', 'Employer EPF (3.67%)', 'LOP Days'];
    const lines = [header.map(this.csvEscape).join(',')];

    for (const r of records) {
      const pfEmpComp = (r.components || []).find((c) => c.type === 'DEDUCTION' && /provident fund|pf/i.test(c.name || ''));
      const pfEmp = pfEmpComp ? Number(pfEmpComp.amount) : 0;
      if (pfEmp <= 0) continue;

      const p = byProfileId.get(r.employeeId);
      const name = p ? `${p.firstName || ''} ${p.lastName || ''}`.trim() : '';
      const epfWage = round(pfEmp / 0.12);
      const epsWage = Math.min(epfWage, 15000);
      const epsAmt = round(epsWage * 0.0833);
      const epfErDiff = round(Math.max(0, pfEmp - epsAmt));
      let lopDays = 0;
      if (r.attendanceSnapshotJson) {
        try {
          const snap = JSON.parse(r.attendanceSnapshotJson);
          lopDays = Number(snap.lopDays ?? snap.unpaidDays ?? 0);
        } catch { /* ignore */ }
      }
      lines.push([
        uanByProfileId.get(r.employeeId) || '',
        p?.employeeCode || '',
        name,
        Number(r.grossEarnings || 0).toFixed(2),
        epfWage.toFixed(2),
        epsWage.toFixed(2),
        pfEmp.toFixed(2),
        epsAmt.toFixed(2),
        epfErDiff.toFixed(2),
        lopDays,
      ].map(this.csvEscape).join(','));
    }
    return {
      csv: lines.join('\r\n'),
      filename: `PF-ECR-${y}-${String(m).padStart(2, '0')}.csv`,
    };
  }

  static async exportEsicChallan(reqUser, { month, year }) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to export ESIC challan.', 403);
    }
    const m = Number(month);
    const y = Number(year);
    if (!m || !y) throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Month and year are required.', 400);

    const prismaClient = getPrisma();
    const records = await prismaClient.payrollRecord.findMany({
      where: { month: m, year: y, status: { in: ['APPROVED', 'LOCKED', 'PAID'] } },
      include: { components: true },
      orderBy: { id: 'asc' },
    });

    const empIds = [...new Set(records.map((r) => r.employeeId))];
    const [profiles, payrollProfiles] = await Promise.all([
      empIds.length
        ? prismaClient.employeeProfile.findMany({ where: { id: { in: empIds } }, select: { id: true, employeeCode: true, firstName: true, lastName: true } })
        : [],
      empIds.length
        ? prismaClient.employeePayrollProfile.findMany({ where: { employeeId: { in: empIds } }, select: { employeeId: true, esicNumber: true } })
        : [],
    ]);
    const byProfileId = new Map(profiles.map((p) => [p.id, p]));
    const esicByProfileId = new Map(payrollProfiles.map((p) => [p.employeeId, p.esicNumber || '']));

    const header = ['ESIC Number', 'Employee Code', 'Employee Name', 'Paid Days', 'Gross Wages', 'Employee ESIC (0.75%)', 'Employer ESIC (3.25%)', 'Total ESIC'];
    const lines = [header.map(this.csvEscape).join(',')];

    for (const r of records) {
      const esiEmpComp = (r.components || []).find((c) => c.type === 'DEDUCTION' && /esi/i.test(c.name || ''));
      const esiErComp = (r.components || []).find((c) => c.type === 'MEMO' && /esi/i.test(c.name || ''));
      const esiEmp = esiEmpComp ? Number(esiEmpComp.amount) : 0;
      const esiEr = esiErComp ? Number(esiErComp.amount) : 0;
      if (esiEmp <= 0 && esiEr <= 0) continue;

      const p = byProfileId.get(r.employeeId);
      const name = p ? `${p.firstName || ''} ${p.lastName || ''}`.trim() : '';
      let paidDays = '';
      if (r.attendanceSnapshotJson) {
        try {
          const snap = JSON.parse(r.attendanceSnapshotJson);
          paidDays = snap.paidDays ?? snap.presentDays ?? '';
        } catch { /* ignore */ }
      }
      lines.push([
        esicByProfileId.get(r.employeeId) || '',
        p?.employeeCode || '',
        name,
        paidDays,
        Number(r.grossEarnings || 0).toFixed(2),
        esiEmp.toFixed(2),
        esiEr.toFixed(2),
        (esiEmp + esiEr).toFixed(2),
      ].map(this.csvEscape).join(','));
    }
    return {
      csv: lines.join('\r\n'),
      filename: `ESIC-Challan-${y}-${String(m).padStart(2, '0')}.csv`,
    };
  }

  // ---- Employee Offboarding & Full & Final (F&F) Settlement ----

  static async getFnfPreview(reqUser, employeeId, lastWorkingDate) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view F&F settlement.', 403);
    }
    const prismaClient = getPrisma();
    const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const lwd = lastWorkingDate ? new Date(lastWorkingDate) : new Date();
    if (Number.isNaN(lwd.getTime())) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Invalid last working date.', 400);
    }

    const profileId = await this.resolveProfileId(prismaClient, employeeId);
    let monthlyCTC = 0;
    let monthlyGross = 0;
    if (profileId) {
      const structure = await this.findOpenSalaryStructure(prismaClient, profileId, {
        include: { components: { where: { isActive: true } } },
      });
      if (structure) {
        monthlyCTC = round(Number(structure.monthlyCTC) || 0);
        const earnSum = (structure.components || [])
          .filter((c) => c.type === 'EARNING')
          .reduce((s, c) => s + (Number(c.amount) || 0), 0);
        monthlyGross = earnSum > 0 ? round(earnSum) : monthlyCTC;
      }
    }

    const year = lwd.getUTCFullYear();
    const month = lwd.getUTCMonth() + 1;
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const proRataDays = lwd.getUTCDate();
    const proRataSalary = round((monthlyGross / daysInMonth) * proRataDays);

    // Unused paid leave balance for the exit year
    let unusedPaidLeaveDays = 0;
    try {
      const lbRows = await prismaClient.$queryRawUnsafe(
        `SELECT COALESCE(SUM(lb.availableBalance), 0) AS total
         FROM leave_balances lb
         JOIN leave_types lt ON BINARY lt.id = BINARY lb.leaveTypeId
         WHERE lb.employeeId = ? AND lb.year = ? AND lt.classification = 'PAID' AND lt.isActive = 1`,
        Number(employeeId),
        year
      );
      unusedPaidLeaveDays = round(Number(lbRows?.[0]?.total || 0));
    } catch { /* ignore */ }
    const leaveEncashment = round((monthlyGross / 30) * unusedPaidLeaveDays);

    // Active loan outstanding balance
    let outstandingLoans = 0;
    if (profileId) {
      const loans = await prismaClient.employeeLoan.findMany({
        where: { employeeId: profileId, status: 'ACTIVE' },
        select: { outstandingAmount: true },
      }).catch(() => []);
      outstandingLoans = round(loans.reduce((s, l) => s + (Number(l.outstandingAmount) || 0), 0));
    }

    const netFnfPayable = round(proRataSalary + leaveEncashment - outstandingLoans);

    return {
      employeeId: String(employeeId),
      lastWorkingDate: lwd.toISOString().slice(0, 10),
      monthlyCTC,
      monthlyGross,
      daysInMonth,
      proRataDays,
      proRataSalary,
      unusedPaidLeaveDays,
      leaveEncashment,
      outstandingLoans,
      netFnfPayable,
    };
  }

  static async offboardEmployee(reqUser, employeeId, { lastWorkingDate, reason = '', notes = '' }) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to offboard employees.', 403);
    }
    const prismaClient = getPrisma();
    const preview = await this.getFnfPreview(reqUser, employeeId, lastWorkingDate);

    // Deactivate employee & login account cleanly
    const empRows = await prismaClient.$queryRawUnsafe(
      'SELECT id, userId, employeeCode FROM employees WHERE id = ? LIMIT 1',
      Number(employeeId)
    );
    if (!empRows || !empRows.length) {
      throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found.', 404);
    }
    const emp = empRows[0];
    await prismaClient.$executeRawUnsafe(
      "UPDATE employees SET status = 'INACTIVE', updatedAt = NOW(3) WHERE id = ?",
      Number(emp.id)
    );
    if (emp.userId) {
      await prismaClient.$executeRawUnsafe(
        'UPDATE users SET isActive = 0, updatedAt = NOW(3) WHERE id = ?',
        Number(emp.userId)
      );
    }

    this.writeConfigAudit(prismaClient, {
      actorId: reqUser.id,
      action: 'EMPLOYEE_OFFBOARDED',
      afterValue: {
        employeeId: String(emp.id),
        employeeCode: emp.employeeCode,
        lastWorkingDate: preview.lastWorkingDate,
        reason: String(reason || '').trim(),
        notes: String(notes || '').trim(),
        fnf: preview,
      },
    });

    logger.info('Employee offboarded with F&F summary', { employeeId: emp.id, lastWorkingDate: preview.lastWorkingDate, by: reqUser.email });
    return { status: 'INACTIVE', fnf: preview };
  }

  // ---- Payroll period lifecycle ----

  static async getOrCreatePayrollPeriod(reqUser, { month, year, payrollGroup = null }) {
    if (!this.canManagePayroll(reqUser) || !this.isValidMonthYear(month, year)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to manage this payroll period.', 403);
    }
    const prismaClient = getPrisma();
    let period = await prismaClient.payrollPeriod.findFirst({ where: { month, year, payrollGroup } });
    if (!period) {
      period = await prismaClient.payrollPeriod.create({ data: { month, year, payrollGroup, createdBy: Number(reqUser.id) } });
      await this.writePayrollAudit(prismaClient, { payrollPeriodId: period.id, actorId: reqUser.id, action: 'PERIOD_CREATED', afterValue: period });
    }
    return period;
  }

  // Period status state machine. Multi-step: HR calculates -> HR reviews ->
  // Finance reviews -> the approver approves -> locks -> marks paid. A locked
  // period may only be reopened through an authorized unlock that records the
  // reason and actor.
  static get PERIOD_TRANSITIONS() {
    return {
      DRAFT: ['CALCULATED'],
      CALCULATED: ['UNDER_REVIEW'],
      UNDER_REVIEW: ['PENDING_APPROVAL', 'CALCULATED'],
      PENDING_APPROVAL: ['APPROVED', 'UNDER_REVIEW'],
      APPROVED: ['LOCKED'],
      LOCKED: ['PAID', 'APPROVED'], // PAID finalizes; APPROVED = authorized unlock
      PAID: [],
    };
  }

  static async transitionPayrollPeriod(reqUser, periodId, status, reason = '') {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to manage payroll periods.', 403);
    }
    const prismaClient = getPrisma();
    const previous = await prismaClient.payrollPeriod.findUnique({ where: { id: Number(periodId) } });
    if (!previous) throw new AppError(AppErrorCodes.NOT_FOUND, 'Payroll period not found.', 404);

    // An authorized unlock: LOCKED -> APPROVED requires a recorded reason.
    const isUnlock = previous.status === 'LOCKED' && status === 'APPROVED';
    if (isUnlock && !reason.trim()) {
      throw new AppError(PayrollErrorCodes.PAYROLL_LOCKED, 'A correction reason is required to unlock a locked payroll period.', 409);
    }
    // Role gates on sensitive forward steps.
    if (['APPROVED', 'LOCKED', 'PAID'].includes(status) && !isUnlock && reqUser.role !== Role.SUPER_ADMIN) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'Only Super Admin can approve, lock, or mark a payroll period as paid.', 403);
    }
    const allowed = this.PERIOD_TRANSITIONS[previous.status] || [];
    if (!allowed.includes(status)) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR,
        `Cannot move a payroll period from ${previous.status} to ${status}. Allowed: ${allowed.join(', ') || 'none'}.`, 409);
    }

    const now = new Date();
    const period = await prismaClient.payrollPeriod.update({
      where: { id: previous.id },
      data: {
        status,
        lockedAt: status === 'LOCKED' ? now : null,
        lockedBy: status === 'LOCKED' ? Number(reqUser.id) : null,
        paidAt: status === 'PAID' ? now : null,
        unlockedAt: isUnlock ? now : null,
        unlockedBy: isUnlock ? Number(reqUser.id) : null,
        unlockReason: isUnlock ? reason.trim() : null,
      },
    });
    await this.writePayrollAudit(prismaClient, {
      payrollPeriodId: period.id, actorId: reqUser.id,
      action: isUnlock ? 'PERIOD_UNLOCKED' : `PERIOD_${status}`, reason: reason || null,
      beforeValue: previous, afterValue: period,
    });
    return period;
  }

  // Explicit review gates that sit on the period record so the approval
  // trail answers "who reviewed this, and when" without mining audit logs.
  static async recordPayrollPeriodReview(reqUser, periodId, gate) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to review payroll periods.', 403);
    }
    if (!['HR_REVIEW', 'FINANCE_REVIEW'].includes(gate)) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Review gate must be HR_REVIEW or FINANCE_REVIEW.', 400);
    }
    const prismaClient = getPrisma();
    const previous = await prismaClient.payrollPeriod.findUnique({ where: { id: Number(periodId) } });
    if (!previous) throw new AppError(AppErrorCodes.NOT_FOUND, 'Payroll period not found.', 404);
    if (['LOCKED', 'PAID'].includes(previous.status)) {
      throw new AppError(PayrollErrorCodes.PAYROLL_LOCKED, 'A locked payroll period cannot be reviewed; unlock it first.', 409);
    }
    const now = new Date();
    const data = gate === 'HR_REVIEW'
      ? { hrReviewedAt: now, hrReviewedBy: Number(reqUser.id) }
      : { financeReviewedAt: now, financeReviewedBy: Number(reqUser.id) };
    const period = await prismaClient.payrollPeriod.update({ where: { id: previous.id }, data });
    await this.writePayrollAudit(prismaClient, {
      payrollPeriodId: period.id, actorId: reqUser.id,
      action: `PERIOD_${gate}_RECORDED`, beforeValue: previous, afterValue: period,
    });
    return period;
  }

  // Lock a payroll period after verifying the HR user's password. This is
  // the confirmation gate: a wrong password aborts with 401 and the period
  // stays in its current state. On success the period moves to LOCKED and
  // every attached approved record becomes frozen.
  static async lockPayrollPeriodWithPassword(reqUser, periodId, password) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to lock payroll periods.', 403);
    }
    const prismaClient = getPrisma();
    const user = await prismaClient.user.findUnique({
      where: { id: Number(reqUser.id) },
      select: { id: true, passwordHash: true },
    });
    if (!user || !user.passwordHash) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'Account not found or has no password set.', 403);
    }
    const valid = await comparePassword(String(password || ''), user.passwordHash);
    if (!valid) {
      throw new AppError(AppErrorCodes.UNAUTHORIZED, 'Password confirmation failed.', 401);
    }
    const previous = await prismaClient.payrollPeriod.findUnique({ where: { id: Number(periodId) } });
    if (!previous) throw new AppError(AppErrorCodes.NOT_FOUND, 'Payroll period not found.', 404);
    if (previous.status === 'LOCKED') {
      throw new AppError(PayrollErrorCodes.PAYROLL_LOCKED, 'Period is already locked.', 409);
    }
    if (previous.status === 'PAID') {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'A paid period cannot be locked.', 409);
    }
    const now = new Date();
    const period = await prismaClient.payrollPeriod.update({
      where: { id: previous.id },
      data: { status: 'LOCKED', lockedAt: now, lockedBy: Number(reqUser.id) },
    });
    // Freeze every attached approved record that is not already locked.
    const records = await prismaClient.payrollRecord.findMany({
      where: { periodId: period.id, status: 'APPROVED', lockedAt: null },
    });
    for (const rec of records) {
      await prismaClient.payrollRecord.update({
        where: { id: rec.id },
        data: { lockedAt: now, lockedBy: Number(reqUser.id) },
      });
      await this.writePayrollAudit(prismaClient, {
        payrollRecordId: rec.id, actorId: reqUser.id,
        action: 'PAYROLL_LOCKED',
        beforeValue: { lockedAt: null }, afterValue: { lockedAt: now },
      });
    }
    await this.writePayrollAudit(prismaClient, {
      payrollPeriodId: period.id, actorId: reqUser.id,
      action: 'PERIOD_LOCKED', beforeValue: previous, afterValue: period,
    });
    return { period, lockedRecords: records.length };
  }

  // Bulk-generate PDF payslips for every approved record in a period and
  // archive them (payslips table + pdfPath). Returns an array of generated
  // payslips. Only approved records that do not already have a payslip are
  // processed — re-running skips duplicates.
  static async generateBulkPayslips(reqUser, periodId) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to generate payslips.', 403);
    }
    const prismaClient = getPrisma();
    const period = await prismaClient.payrollPeriod.findUnique({
      where: { id: Number(periodId) },
    });
    if (!period) throw new AppError(AppErrorCodes.NOT_FOUND, 'Payroll period not found.', 404);
    if (period.status !== 'LOCKED' && period.status !== 'PAID') {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR,
        'Payslips can only be generated for a locked or paid period.', 409);
    }
    // Find approved records in this period that still need a payslip.
    const existing = await prismaClient.payslip.findMany({
      where: { payrollRecord: { periodId: Number(periodId) } },
      select: { payrollRecordId: true },
    });
    const existingIds = new Set(existing.map((p) => p.payrollRecordId));
    const records = await prismaClient.payrollRecord.findMany({
      where: {
        periodId: Number(periodId),
        status: 'APPROVED',
        id: { notIn: Array.from(existingIds) },
      },
      include: {
        components: { orderBy: { sortOrder: 'asc' } },
        employee: true,
      },
    });
    const results = [];
    for (const payroll of records) {
      const existingPayslip = await prismaClient.payslip.findUnique({
        where: { payrollRecordId: payroll.id },
      });
      if (existingPayslip) continue;
      const payslip = await prismaClient.payslip.create({
        data: {
          payrollRecordId: payroll.id,
          employeeId: payroll.employeeId,
          month: payroll.month,
          year: payroll.year,
          pdfPath: null,
          generatedBy: reqUser.id,
        },
      });
      await this.writePayrollAudit(prismaClient, {
        payrollRecordId: payroll.id, actorId: reqUser.id,
        action: 'PAYSLIP_GENERATED', afterValue: { payslipId: payslip.id },
      });
      results.push({
        id: payslip.id,
        payrollRecordId: payslip.payrollRecordId,
        employeeId: payslip.employeeId,
        employeeCode: payroll.employee?.employeeCode || null,
        month: payslip.month,
        year: payslip.year,
        generatedAt: payslip.generatedAt,
      });
    }
    return results;
  }

  // Reopen a locked period back to APPROVED. Requires a mandatory reason;
  // this is the authorized unlock path that the frontend's "HR Reopen"
  // button invokes after password confirmation. All records frozen during
  // the lock are also reopened to APPROVED (lockedAt/By cleared).
  static async reopenLockedPeriod(reqUser, periodId, reason) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to reopen payroll periods.', 403);
    }
    if (!reason || !String(reason).trim()) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'A correction reason is required to reopen a locked period.', 400);
    }
    const prismaClient = getPrisma();
    const previous = await prismaClient.payrollPeriod.findUnique({ where: { id: Number(periodId) } });
    if (!previous) throw new AppError(AppErrorCodes.NOT_FOUND, 'Payroll period not found.', 404);
    if (previous.status !== 'LOCKED') {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR,
        'Only a locked payroll period can be reopened.', 409);
    }
    const now = new Date();
    const period = await prismaClient.payrollPeriod.update({
      where: { id: previous.id },
      data: {
        status: 'APPROVED',
        unlockedAt: now,
        unlockedBy: Number(reqUser.id),
        unlockReason: String(reason).trim().slice(0, 500),
        lockedAt: null,
        lockedBy: null,
      },
    });
    // Reopen every record locked during this period.
    const lockedRecords = await prismaClient.payrollRecord.findMany({
      where: { periodId: period.id, status: 'APPROVED', lockedAt: { not: null } },
    });
    for (const rec of lockedRecords) {
      await prismaClient.payrollRecord.update({
        where: { id: rec.id },
        data: { lockedAt: null, lockedBy: null },
      });
      await this.writePayrollAudit(prismaClient, {
        payrollRecordId: rec.id, actorId: reqUser.id,
        action: 'PAYROLL_UNLOCKED', reason: period.unlockReason,
        beforeValue: { lockedAt: rec.lockedAt, lockedBy: rec.lockedBy },
        afterValue: { lockedAt: null, lockedBy: null },
      });
    }
    await this.writePayrollAudit(prismaClient, {
      payrollPeriodId: period.id, actorId: reqUser.id,
      action: 'PERIOD_REOPENED', reason: period.unlockReason,
      beforeValue: previous, afterValue: period,
    });
    return { period, reopenedRecords: lockedRecords.length };
  }

  // ---- Effective-dated statutory configuration ----

  static async listStatutorySettings(reqUser, { statutoryType, stateCode, asOf } = {}) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view statutory settings.', 403);
    }
    const date = asOf ? new Date(asOf) : new Date();
    const where = { isActive: true };
    if (statutoryType) where.statutoryType = statutoryType;
    if (stateCode) where.stateCode = stateCode.toUpperCase();
    if (asOf) where.AND = [{ effectiveFrom: { lte: date } }, { OR: [{ effectiveTo: null }, { effectiveTo: { gte: date } }] }];
    return getPrisma().payrollStatutorySetting.findMany({ where, orderBy: [{ statutoryType: 'asc' }, { stateCode: 'asc' }, { effectiveFrom: 'desc' }] });
  }

  static async createStatutorySetting(reqUser, data) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to manage statutory settings.', 403);
    }
    const statutoryType = String(data.statutoryType || '').trim().toUpperCase();
    if (!['EPF', 'EPS', 'EDLI', 'PF_ADMIN', 'ESI', 'PT', 'LWF', 'TDS', 'GRATUITY', 'BONUS'].includes(statutoryType)) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Unsupported statutory setting type.', 400);
    }
    const from = new Date(data.effectiveFrom);
    const to = data.effectiveTo ? new Date(data.effectiveTo) : null;
    if (Number.isNaN(from.getTime()) || (to && (Number.isNaN(to.getTime()) || to < from))) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Provide a valid effective date range.', 400);
    }
    const prismaClient = getPrisma();
    const created = await prismaClient.payrollStatutorySetting.create({ data: {
      statutoryType, stateCode: data.stateCode ? String(data.stateCode).toUpperCase() : null,
      employeeRate: Number(data.employeeRate || 0), employerRate: Number(data.employerRate || 0),
      wageBasis: data.wageBasis || 'GROSS', wageCeiling: data.wageCeiling == null ? null : Number(data.wageCeiling),
      eligibilityJson: data.eligibility ? JSON.stringify(data.eligibility) : null,
      configurationJson: data.configuration ? JSON.stringify(data.configuration) : null,
      effectiveFrom: from, effectiveTo: to, isActive: data.isActive !== false, createdBy: Number(reqUser.id),
    } });
    await this.writePayrollAudit(prismaClient, { actorId: reqUser.id, action: 'STATUTORY_SETTING_CREATED', afterValue: created });
    return created;
  }

  static async updateStatutorySetting(reqUser, id, data) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to manage statutory settings.', 403);
    }
    const prismaClient = getPrisma();
    const before = await prismaClient.payrollStatutorySetting.findUnique({ where: { id: Number(id) } });
    if (!before) throw new AppError(AppErrorCodes.NOT_FOUND, 'Statutory setting not found.', 404);
    const update = {};
    for (const key of ['employeeRate', 'employerRate', 'wageBasis', 'wageCeiling', 'isActive']) if (data[key] !== undefined) update[key] = data[key];
    if (data.stateCode !== undefined) update.stateCode = data.stateCode ? String(data.stateCode).toUpperCase() : null;
    if (data.effectiveFrom !== undefined) update.effectiveFrom = new Date(data.effectiveFrom);
    if (data.effectiveTo !== undefined) update.effectiveTo = data.effectiveTo ? new Date(data.effectiveTo) : null;
    if (data.eligibility !== undefined) update.eligibilityJson = data.eligibility ? JSON.stringify(data.eligibility) : null;
    if (data.configuration !== undefined) update.configurationJson = data.configuration ? JSON.stringify(data.configuration) : null;
    const updated = await prismaClient.payrollStatutorySetting.update({ where: { id: before.id }, data: update });
    await this.writePayrollAudit(prismaClient, { actorId: reqUser.id, action: 'STATUTORY_SETTING_UPDATED', beforeValue: before, afterValue: updated });
    return updated;
  }

  // ---- Employee payroll profile (sensitive data is server-authorized) ----

  static async getEmployeePayrollProfile(reqUser, employeeId) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view payroll profiles.', 403);
    }
    await ensurePayrollSchema();
    const prismaClient = getPrisma();
    // The UI may pass either an employees.id or a profile id — resolve so
    // both work (the raw id check below would 404 / hit the wrong person).
    const profileKey = await this.resolveProfileId(prismaClient, employeeId);
    if (!profileKey) throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found.', 404);
    return prismaClient.employeePayrollProfile.findUnique({ where: { employeeId: profileKey } });
  }

  static async upsertEmployeePayrollProfile(reqUser, employeeId, data) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to manage payroll profiles.', 403);
    }
    await ensurePayrollSchema();
    const prismaClient = getPrisma();
    // Resolve so either an employees.id or a profile id works; a null
    // result means the employee has no login-linked profile.
    const id = await this.resolveProfileId(prismaClient, employeeId);
    if (!id) throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found.', 404);
    const profileData = {};
    for (const key of ['pan', 'uan', 'esicNumber', 'bankName', 'bankAccountMasked', 'bankIfsc', 'taxRegime', 'pfApplicable', 'esiApplicable', 'voluntaryPfRate', 'salaryOnHold', 'holdReason', 'stateCode', 'gender', 'ptApplicable', 'workLocation', 'ptCategory', 'ptExempt', 'ptExemptionCategory', 'ptExemptionDocument', 'ptExemptionApprovedBy', 'ptExemptionStatus']) {
      if (data[key] !== undefined) profileData[key] = data[key] === '' ? null : data[key];
    }
    // Statutory CTC v3 per-employee switches.
    if (data.pfOnActualBasic !== undefined) profileData.pfOnActualBasic = Boolean(data.pfOnActualBasic);
    if (data.esiOverride !== undefined) profileData.esiOverride = data.esiOverride === '' ? null : String(data.esiOverride).toUpperCase();
    // Exiter context: date/number fields validated and normalized explicitly.
    if (data.exitDate !== undefined) {
      profileData.exitDate = data.exitDate ? new Date(data.exitDate) : null;
      if (data.exitDate && Number.isNaN(profileData.exitDate.getTime())) {
        throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'exitDate is not a valid date.', 400);
      }
    }
    if (data.noticePeriodDays !== undefined) {
      profileData.noticePeriodDays = Math.max(0, Number(data.noticePeriodDays) || 0);
    }
    // PT exemption window: date-only fields, normalize or null.
    for (const dateKey of ['ptExemptionValidFrom', 'ptExemptionValidUntil']) {
      if (data[dateKey] !== undefined) {
        profileData[dateKey] = data[dateKey] ? new Date(data[dateKey]) : null;
        if (profileData[dateKey] && Number.isNaN(profileData[dateKey].getTime())) {
          throw new AppError(AppErrorCodes.VALIDATION_ERROR, `${dateKey} is not a valid date.`, 400);
        }
      }
    }
    if (data.ptExemptionApprovedBy !== undefined) {
      profileData.ptExemptionApprovedBy = data.ptExemptionApprovedBy == null ? null : Number(data.ptExemptionApprovedBy);
    }
    if (profileData.pan && !/^[A-Z]{5}[0-9]{4}[A-Z]$/i.test(String(profileData.pan))) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'PAN must use the standard 10-character format.', 400);
    }
    if (profileData.bankIfsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/i.test(String(profileData.bankIfsc))) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'IFSC code format is invalid.', 400);
    }
    const before = await prismaClient.employeePayrollProfile.findUnique({ where: { employeeId: id } });
    const updated = await prismaClient.employeePayrollProfile.upsert({
      where: { employeeId: id }, create: { employeeId: id, ...profileData }, update: profileData,
    });
    await this.writePayrollAudit(prismaClient, { actorId: reqUser.id, action: 'EMPLOYEE_PAYROLL_PROFILE_UPDATED', beforeValue: before, afterValue: updated });
    return updated;
  }

  static async ensureAttendanceUpdatedForPeriod(prismaClient, month, year) {
    return this.ensureAttendanceUpdatedForPeriodInternal(prismaClient, month, year);
  }

  static async ensureAttendanceUpdatedForPeriodInternal(prismaClient, month, year) {
    const m = Number(month);
    const y = Number(year);
    const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
    const todayY = istNow.getUTCFullYear();
    const todayM = istNow.getUTCMonth() + 1;
    const todayD = istNow.getUTCDate();

    if (y > todayY || (y === todayY && m > todayM)) {
      throw new AppError(
        AppErrorCodes.CONFLICT,
        `Cannot run payroll for future period ${String(m).padStart(2, '0')}/${y}.`,
        409
      );
    }

    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const targetDay = (y === todayY && m === todayM) ? todayD : daysInMonth;
    const monthStart = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0));
    const nextMonthStart = new Date(Date.UTC(y, m, 1, 0, 0, 0));

    const holidayRows = await prismaClient.$queryRawUnsafe(
      'SELECT date FROM holidays WHERE date >= ? AND date < ?',
      monthStart,
      nextMonthStart
    ).catch(() => []);
    const holidaySet = new Set(
      (holidayRows || []).map((h) => new Date(h.date).toISOString().slice(0, 10))
    );

    let lastWorkingDay = 0;
    for (let d = targetDay; d >= 1; d -= 1) {
      const dt = new Date(Date.UTC(y, m - 1, d));
      const dow = dt.getUTCDay();
      const key = dt.toISOString().slice(0, 10);
      if (dow !== 0 && dow !== 6 && !holidaySet.has(key)) {
        lastWorkingDay = d;
        break;
      }
    }
    if (lastWorkingDay === 0) return;

    const latestRows = await prismaClient.$queryRawUnsafe(
      'SELECT MAX(punchTime) AS latestPunch FROM attendance_logs WHERE punchTime >= ? AND punchTime < ?',
      monthStart,
      nextMonthStart
    );
    const latestPunch = latestRows?.[0]?.latestPunch ? new Date(latestRows[0].latestPunch) : null;
    const periodLabel = `${String(m).padStart(2, '0')}/${y}`;
    if (!latestPunch || Number.isNaN(latestPunch.getTime())) {
      throw new AppError(
        AppErrorCodes.CONFLICT,
        `Attendance is not updated for ${periodLabel}. Please upload/update the attendance table up to ${String(lastWorkingDay).padStart(2, '0')}/${periodLabel} before running payroll.`,
        409
      );
    }
    const latestDay = latestPunch.getUTCDate();
    if (latestDay < lastWorkingDay) {
      throw new AppError(
        AppErrorCodes.CONFLICT,
        `Attendance is only updated up to ${String(latestDay).padStart(2, '0')}/${periodLabel} (expected up to ${String(lastWorkingDay).padStart(2, '0')}/${periodLabel}). Please update the attendance table first before running payroll.`,
        409
      );
    }
  }

  static async getAttendancePayrollInputs(reqUser, employeeProfileId, month, year, periodId) {
    if (!this.canManagePayroll(reqUser) || !this.isValidMonthYear(Number(month), Number(year))) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'A valid employee and payroll period are required.', 400);
    }
    const prismaClient = getPrisma();
    // Internal callers (createPayroll) already pass a profile id, so check
    // the profiles table FIRST — otherwise a profile id that numerically
    // collides with a different employee's employees.id would resolve to
    // the wrong person. A bare employees.id falls back to the userId link.
    const numKey = Number(employeeProfileId);
    const directProfile = await prismaClient.$queryRawUnsafe(
      'SELECT id FROM employee_profiles WHERE id = ? LIMIT 1',
      numKey
    );
    const profileKey = directProfile && directProfile.length
      ? numKey
      : await this.resolveProfileId(prismaClient, employeeProfileId);
    if (!profileKey) throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found.', 404);
    const profile = await prismaClient.employeeProfile.findUnique({ where: { id: profileKey }, select: { userId: true } });
    if (!profile) throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found.', 404);
    const legacyEmployee = await prismaClient.employee.findUnique({ where: { userId: profile.userId }, select: { id: true } });
    if (!legacyEmployee) {
      return { totalCalendarDays: new Date(Number(year), Number(month), 0).getDate(), workingDays: 0, presentDays: 0, paidLeaveDays: 0, unpaidLeaveDays: 0, lopDays: 0, halfDays: 0, prorationFactor: 1, warnings: ['No linked attendance employee record found; salary was not prorated.'] };
    }
    const matrix = await AttendanceService.computeMatrix(prismaClient, { yearNum: Number(year), monthNum: Number(month), employeeId: legacyEmployee.id });
    const allDays = matrix.rows[0]?.days || [];

    // Payroll is usually run before the month ends (e.g. on the 28th or 29th),
    // so days after today / the cutoff have no attendance yet. Counting them
    // as absent would dock pay for days the employee has not worked through no
    // fault of their own — restrict the proration window to today/cutoff.
    let effectiveCutoff = allDays.length;
    const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
    if (Number(year) === istNow.getUTCFullYear() && Number(month) === (istNow.getUTCMonth() + 1)) {
      effectiveCutoff = Math.min(effectiveCutoff, istNow.getUTCDate());
    }
    const envCutoff = Number(env.PAYROLL_CUTOFF_DAY) || 0;
    if (envCutoff > 0 && envCutoff < effectiveCutoff) effectiveCutoff = envCutoff;
    if (Number(periodId)) {
      const period = await prismaClient.payrollPeriod.findUnique({
        where: { id: Number(periodId) },
        select: { payrollCutoffDay: true },
      });
      const periodCutoff = Number(period?.payrollCutoffDay) || 0;
      if (periodCutoff > 0 && periodCutoff < effectiveCutoff) effectiveCutoff = periodCutoff;
    }
    const cutoffDay = effectiveCutoff;
    const days = allDays.filter((day) => day.day <= cutoffDay);
    const working = days.filter((day) => !day.isOffDay);
    const present = working.reduce((total, day) => {
      if (day.status === 'P') return total + 1;
      if (day.status === 'WFH') return total + (day.wfhHalfDay ? 0.5 : 1);
      if (day.status === 'CO') return total + (day.compOffHalfDay ? 0.5 : 1);
      if (day.status === 'FHDL' || day.status === 'SHDL' || day.status === 'H') return total + 0.5;
      return total;
    }, 0);
    const isUnpaidLeave = (day) => Boolean(day.isUnpaidLeave) || /UNPAID|LWP|LOSS/i.test(String(day.leaveType || ''));
    const paidLeave = working.filter((day) => day.status === 'L' && !isUnpaidLeave(day)).length;
    const unpaidLeaveDays = working.filter((day) => day.status === 'L' && isUnpaidLeave(day)).length;
    const plDays = working.filter((day) => day.status === 'L' && /^(PRIVILEGE|PL)$/i.test(String(day.leaveType || ''))).length;
    const slDays = working.filter((day) => day.status === 'L' && /^(SICK|SL)$/i.test(String(day.leaveType || ''))).length;
    const coDays = working.reduce((sum, day) => sum + (day.status === 'CO' ? (day.compOffHalfDay ? 0.5 : 1) : 0), 0);
    const halfDays = working.filter(
      (day) => ['FHDL', 'SHDL', 'H'].includes(day.status)
        || (day.status === 'WFH' && day.wfhHalfDay)
        || (day.status === 'CO' && day.compOffHalfDay)
    ).length;
    const totalCalendarDays = allDays.length;
    const rawLop = Math.max(0, working.length - present - paidLeave);
    const noPaidAttendance = working.length > 0 && present === 0 && paidLeave === 0;
    const lop = noPaidAttendance ? cutoffDay : rawLop;
    const paidDays = noPaidAttendance ? 0 : Math.max(0, totalCalendarDays - lop);
    const prorationFactor = totalCalendarDays > 0 ? Math.min(1, Math.max(0, paidDays / totalCalendarDays)) : 1;
    const warnings = [
      ...(paidLeave ? ['Approved paid leave is included as paid days; LWP/unpaid days are deducted.'] : []),
      ...(lop > 0 ? [`${lop} LWP day(s) deducted from earnings.`] : []),
      ...(noPaidAttendance ? ['No paid attendance was found; verify attendance before approving payroll.'] : []),
      ...(cutoffDay < allDays.length ? [`Payroll cutoff is day ${cutoffDay}; days ${cutoffDay + 1}–${allDays.length} are excluded from LWP.`] : []),
    ];
    return {
      totalCalendarDays, workingDays: totalCalendarDays, presentDays: paidDays,
      paidLeaveDays: paidLeave, unpaidLeaveDays, plDays, slDays, coDays, lopDays: lop, halfDays,
      prorationFactor,
      cutoffDay,
      warnings,
    };
  }

  static prorateEarnings(components, attendanceInputs) {
    const factor = Number(attendanceInputs.prorationFactor);
    if (!Number.isFinite(factor) || factor >= 1) return components;
    return components.map((component) => component.type === 'EARNING'
      ? { ...component, amount: Math.round(Number(component.amount) * factor * 100) / 100 }
      : component);
  }

  /**
   * Statutory CTC v3 — the SINGLE source of truth for PF/ESIC at run time.
   *
   * Rules (India, effective now):
   *   - PF applies to ALL employees unless pfApplicable=false. PF wage =
   *     min(max(Basic+DA, 50% of earned Gross), pfWageCap [25,000]); the
   *     optional per-employee `pfOnActualBasic` flag switches the base to
   *     min(Basic, cap). Employee 12% + employer 12% of the PF wage (the
   *     EPS/EPF/EDLI 8.33/3.67/0.5 split + admin charges are reference
   *     config, default OUTSIDE CTC). Amounts are computed on the EARNED
   *     (prorated) amounts; the ceiling is config (salary_rules.pfWageCap),
   *     not hardcoded.
   *   - ESIC applies when the FULL-MONTH Gross is at or under the 21,000
   *     wage ceiling (config), 0.75% employee + 3.25% employer of the earned
   *     Gross, EACH contribution rounded UP to the whole rupee. The manual
   *     flag survives only as an OVERRIDE (esiApplicable/esiOverride) and a
   *     conflict with the derived value is surfaced as a warning. Contribution
   *     period (Apr–Sep / Oct–Mar): if Gross crossed the ceiling mid-period,
   *     ESIC continues until the period end (carry-over, checked from prior
   *     pay runs in the same period).
   *   - Employer contributions stay INSIDE CTC and are emitted as reference
   *     MEMO rows (never deducted from net pay), consistent with the split
   *     engine and the payslip.
   *
   * @param components the EARNED (possibly prorated) component set
   * @param fullMonthGross the un-prorated Gross, used for ESIC eligibility
   */
  static async applyStatutoryComponents(prismaClient, payrollProfile, components, fullMonthGross, month, year, rules = {}, options = {}) {
    const asOf = new Date(Date.UTC(year, month - 1, 1));
    const settings = await prismaClient.payrollStatutorySetting.findMany({
      where: { isActive: true, effectiveFrom: { lte: asOf }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: asOf } }] },
      orderBy: { effectiveFrom: 'desc' },
    });
    const settingFor = (type, state) => settings.find((setting) => setting.statutoryType === type && (setting.stateCode || null) === (state || null))
      || settings.find((setting) => setting.statutoryType === type && !setting.stateCode) || null;
    const round = (value) => Math.round(value * 100) / 100;
    const earnings = components.filter((component) => component.type === 'EARNING');
    const basic = Number(earnings.find((component) => /^(basic|basic salary)$/i.test(component.name))?.amount || 0);
    const da = Number(earnings.find((component) => /^(da|dearness allowance)$/i.test(component.name))?.amount || 0);
    const gross = earnings.reduce((total, component) => total + Number(component.amount), 0);
    const fullGross = fullMonthGross == null ? gross : Number(fullMonthGross);

    // ---- Configurable ceilings/rates (salary_rules, editable in Configuration) ----
    const cfg = {
      pfPct: Number(rules.pfPct ?? 12),
      pfWageCap: Number(rules.pfWageCap ?? 25000),
      esicEmployeePct: Number(rules.esicEmployeePct ?? 0.75),
      esicEmployerPct: Number(rules.esicEmployerPct ?? 3.25),
      esicWageCeiling: Number(rules.esicWageCeiling ?? 21000),
    };
    const pfSetting = settingFor('EPF', payrollProfile?.stateCode);
    const esiSetting = settingFor('ESI', payrollProfile?.stateCode);
    if (esiSetting?.wageCeiling != null) cfg.esicWageCeiling = Number(esiSetting.wageCeiling);
    const esiEmpRate = esiSetting ? Number(esiSetting.employeeRate) : cfg.esicEmployeePct;
    const esiEmrRate = esiSetting ? Number(esiSetting.employerRate) : cfg.esicEmployerPct;

    const warnings = [];

    // ---- PF (all employees unless pfApplicable=false) ----
    let pfWage = 0;
    let empPF = 0;
    let emrPF = 0;
    if (payrollProfile?.pfApplicable !== false) {
      pfWage = payrollProfile?.pfOnActualBasic
        ? Math.min(basic, cfg.pfWageCap)
        : Math.min(Math.max(basic + da, gross / 2), cfg.pfWageCap);
      const employeeRate = Number(payrollProfile?.voluntaryPfRate ?? (pfSetting ? Number(pfSetting.employeeRate) : cfg.pfPct));
      const employerRate = Number(pfSetting ? pfSetting.employerRate : cfg.pfPct);
      pfWage = round(pfWage);
      empPF = round((pfWage * employeeRate) / 100);
      emrPF = round((pfWage * employerRate) / 100);
    }

    // ---- ESIC: derived from the full-month Gross; manual flag = override ----
    const carryOver = fullGross > cfg.esicWageCeiling
      ? await this.esicEnrolledEarlierInPeriod(prismaClient, payrollProfile, month, year)
      : false;
    const esiOverride =
      payrollProfile?.esiOverride ||
      (payrollProfile?.esiApplicable === true ? 'ON' : payrollProfile?.esiApplicable === false ? 'OFF' : 'AUTO');
    const elig = esicEligible({
      month,
      fullMonthGross: fullGross,
      ceiling: cfg.esicWageCeiling,
      override: esiOverride,
      enrolledThisPeriod: carryOver,
    });
    if (elig.conflict) {
      warnings.push(`ESIC override conflict: manual setting says ${esiOverride} but the derived Gross-based eligibility is ${elig.esicApplies ? 'applies' : 'not applied'} (Gross ₹${fullGross.toLocaleString('en-IN')} vs ceiling ₹${cfg.esicWageCeiling.toLocaleString('en-IN')}). The manual override won.`);
    }
    if (carryOver && elig.esicApplies && fullGross > cfg.esicWageCeiling) {
      warnings.push('ESIC is being continued past the 21,000 ceiling under the contribution-period rule (Gross crossed the ceiling mid-period); it stops at the period end.');
    }
    // Amounts on the EARNED (prorated) Gross; each contribution rounds UP.
    const empESI = elig.esicApplies ? Math.ceil((gross * esiEmpRate) / 100 - 1e-9) : 0;
    const emrESI = elig.esicApplies ? Math.ceil((gross * esiEmrRate) / 100 - 1e-9) : 0;

    // ---- Rebuild the statutory component set (single source of truth) ----
    // When preserveStructureStatutory is true (frozen Team-Salary structures),
    // respect PF / ESIC / PT already defined in the employee's structure
    // instead of double-charging them.
    const preserveStructure = Boolean(options?.preserveStructureStatutory);
    const hasStructurePF = preserveStructure && components.some((c) => /(provident\s*fund|\bpf\b)/i.test(c.name || ''));
    const hasStructureESI = preserveStructure && components.some((c) => /(esic|\besi\b)/i.test(c.name || ''));
    const hasStructurePT = preserveStructure && components.some((c) => /(professional\s*tax|\bpt\b)/i.test(c.name || ''));

    // Drop any stale structural/statutory PF-ESI rows (old structures or
    // frozen duplicates) so an employee is never PF/ESIC-charged twice.
    const STATUTORY_PF_ESI = /^(Provident Fund|PF|ESI|ESIC)/i;
    const result = preserveStructure
      ? [...components]
      : components.filter((component) =>
          component.type !== 'MEMO' && !(STATUTORY_PF_ESI.test(component.name || '') && component.type === 'DEDUCTION'));
    const push = (name, type, amount) => {
      result.push({ salaryComponentId: null, name, type, amount: round(amount), sortOrder: 900 + result.length });
    };
    // Emit rows only when the contribution actually applies — a not-applicable
    // PF/ESIC must not leave zero MEMO/DEDUCTION rows in the record (the
    // snapshot and the payslip stay clean).
    if (!hasStructurePF && payrollProfile?.pfApplicable !== false && empPF > 0) {
      push('Provident Fund (Employee)', 'DEDUCTION', empPF);
      if (emrPF > 0) push('Provident Fund (Employer)', 'MEMO', emrPF);
    }
    if (!hasStructureESI && elig.esicApplies && empESI > 0) {
      push('ESI (Employee)', 'DEDUCTION', empESI);
      if (emrESI > 0) push('ESI (Employer)', 'MEMO', emrESI);
    }
    const appliedSettings = [
      { type: 'EPF', id: pfSetting?.id || null, wage: pfWage, cap: cfg.pfWageCap, employeeRate: empPF ? (pfWage ? (empPF / pfWage) * 100 : 0) : 0, employerRate: emrPF ? (pfWage ? (emrPF / pfWage) * 100 : 0) : 0, base: payrollProfile?.pfOnActualBasic ? 'ACTUAL_BASIC' : 'STATUTORY', applicable: empPF > 0 },
      { type: 'ESI', id: esiSetting?.id || null, wage: gross, ceiling: cfg.esicWageCeiling, employeeRate: esiEmpRate, employerRate: esiEmrRate, applicable: elig.esicApplies, derivedFrom: 'FULL_MONTH_GROSS', override: esiOverride, reason: elig.reason },
    ];
    // ---- Professional Tax (slab engine, state- and category-specific) ----
    // Replaces the old flat professionTax ceiling rule. The slab engine is
    // state-agnostic: it reads PT slabs from payroll_statutory_settings for
    // the employee's work state + statutory category and applies the February
    // amount when the pay period is February. When the employee has no work
    // state (stateCode) set, we fall back to the legacy stateless PT rule
    // (if one is configured) rather than assuming a state — PT is never
    // guessed. A missing category (male/female) yields 0 and a skip flag,
    // not a silent default.
    const legacyPtRule = settingFor('PT', payrollProfile?.stateCode);
    const pt = await this.computeProfessionalTax(prismaClient, payrollProfile, gross, month, year, legacyPtRule, rules);
    if (!hasStructurePT) {
      push('Professional Tax', 'DEDUCTION', pt.amount);
    }
    // Visible warning (not a silent 0): PT is skipped when the employee's
    // gender is missing (or, only when no company default state is set and
    // no stateless rule exists, the state) — surface it so HR fixes the
    // Personal Information instead of wondering why PT is 0.
    if (pt.skipped && pt.skipReason !== 'EXEMPT') {
      warnings.push(`Professional Tax was skipped this run (${pt.skipReason}) and 0 was charged — ${pt.skipReason === 'NO_STATE' ? 'set the work state (company default applies unless overridden)' : pt.skipReason === 'NO_CATEGORY' ? 'set the employee\'s Gender in Personal Information' : 'check the configured PT slabs'} so PT prices correctly.`);
    }
    appliedSettings.push({
      type: 'PT',
      id: pt.settingId,
      amount: pt.amount,
      pt: {
        stateCode: pt.stateCode,
        category: pt.category,
        isFebruary: pt.isFebruary,
        normalPT: pt.normalPT,
        februaryAdjustment: pt.februaryAdjustment,
        exemptionAmount: pt.exemptionAmount,
        finalPT: pt.finalPT,
        isExempt: pt.isExempt,
        skipped: pt.skipped,
        skipReason: pt.skipReason,
        taxableSalaryBasis: pt.taxableSalaryBasis,
        applicableSlabId: pt.applicableSlabId,
        ruleVersion: pt.ruleVersion,
      },
    });
    return {
      components: result,
      appliedSettings,
      // Visible, not silent: ESIC override conflicts, contribution-period
      // carry-over notices and PT skip reasons. Frozen with the record via
      // the statutory snapshot so a later rule change can't erase them.
      warnings,
      esic: { applies: elig.esicApplies, derived: fullGross <= cfg.esicWageCeiling || carryOver, override: esiOverride, reason: elig.reason, carryOver },
      // The computed PT result is returned so the caller (createPayroll) can
      // persist a per-record PT transaction (the trace/audit requirement).
      pt: { stateCode: pt.stateCode, category: pt.category, result: pt },
    };
  }

  /**
   * ESIC contribution-period carry-over: the ESIC contribution period is
   * Apr–Sep / Oct–Mar. If this run's earned Gross is above the ceiling but a
   * PREVIOUS pay run in the same period deducted employee ESIC, the employee
   * was enrolled when they crossed the ceiling mid-period — ESIC continues
   * until the period end (statutory requirement), so it still applies here.
   * Reads the frozen payroll components, never a live re-computation.
   */
  static async esicEnrolledEarlierInPeriod(prismaClient, payrollProfile, month, year) {
    if (!payrollProfile?.employeeId) return false;
    // Absolute months make the Apr–Sep / Oct–Mar period bounds trivial: the
    // current run is at cur = year*12 + month; the period started at
    // start = Apr of this FY (month >= 4) or Oct of the prior FY.
    const cur = Number(year) * 12 + Number(month);
    const start = Number(month) >= 4 ? Number(year) * 12 + 4 : (Number(year) - 1) * 12 + 10;
    const prev = await prismaClient.$queryRawUnsafe(
      `SELECT pc.id FROM payroll_records pr
       JOIN payroll_components pc ON pc.payrollRecordId = pr.id
       WHERE pr.employeeId = ?
         AND pr.status IN ('PENDING_APPROVAL','APPROVED','LOCKED','PAID')
         AND (pr.year * 12 + pr.month) >= ?
         AND (pr.year * 12 + pr.month) < ?
         AND pc.name = 'ESI (Employee)' AND pc.amount > 0
       LIMIT 1`,
      Number(payrollProfile.employeeId), start, cur
    );
    return Boolean(prev && prev.length);
  }

  /**
   * Resolve + compute Professional Tax for a pay period. Returns the amounts
   * plus the trace the PT transaction needs. Legacy fallback: when the
   * employee has no work-state code we honour a stateless PT statutory rule
   * if one exists (the pre-PT-module behaviour), otherwise PT is 0/skipped.
   */
  static async computeProfessionalTax(prismaClient, payrollProfile, gross, month, year, legacyPtRule = null, rules = {}) {
    // Simplify-PT: Maharashtra PT slabs (Indian law) driven by Gender from Personal Details.
    const stateCode = payrollProfile?.stateCode || String(rules.ptDefaultState || 'MH').toUpperCase() || 'MH';
    const isFebruary = Number(month) === 2;
    const payDateISO = new Date(Date.UTC(year, month - 1, 1)).toISOString();
    const resolvedGender = await this.resolveEmployeeGender(prismaClient, null, payrollProfile?.employeeId, payrollProfile);

    if (stateCode) {
      await ProfessionalTaxService.ensureSchema(prismaClient);
      const pt = await ProfessionalTaxService.computeForEmployee(prismaClient, {
        employeeId: payrollProfile?.employeeId,
        stateCode,
        category: resolvedGender || payrollProfile?.ptCategory,
        gender: resolvedGender || payrollProfile?.gender,
        ptProfile: payrollProfile,
        grossSalary: gross,
        month,
        year,
        payDateISO,
      });
      return {
        stateCode,
        category: pt.category,
        settingId: pt.applicableSlabId,
        amount: pt.finalPT,
        normalPT: pt.normalPT,
        februaryAdjustment: pt.februaryAdjustment,
        exemptionAmount: pt.exemptionAmount,
        finalPT: pt.finalPT,
        isExempt: pt.isExempt,
        isFebruary,
        skipped: pt.skipped,
        skipReason: pt.skipReason,
        taxableSalaryBasis: pt.taxableSalaryBasis,
        applicableSlabId: pt.applicableSlabId,
        ruleVersion: pt.ruleVersion,
      };
    }

    // No work state: keep the pre-existing stateless PT rule if configured
    // (passed in from applyStatutoryComponents, where it is already resolved
    // and effective-dated), so employees who pre-date state-specific PT are
    // not unexpectedly zeroed. Deliberately conservative, not a guess at
    // which state applies.
    const flatRow = legacyPtRule;
    if (!flatRow) {
      return {
        stateCode: null,
        category: null,
        settingId: null,
        amount: 0,
        normalPT: 0,
        februaryAdjustment: 0,
        exemptionAmount: 0,
        finalPT: 0,
        isExempt: false,
        isFebruary,
        skipped: true,
        skipReason: 'NO_STATE',
        taxableSalaryBasis: gross,
        applicableSlabId: null,
        ruleVersion: null,
      };
    }
    const amount = flatRow.wageCeiling != null && gross < Number(flatRow.wageCeiling) ? 0 : Number(flatRow.employeeRate);
    return {
      stateCode: null,
      category: null,
      settingId: Number(flatRow.id),
      amount,
      normalPT: amount,
      februaryAdjustment: 0,
      exemptionAmount: 0,
      finalPT: amount,
      isExempt: false,
      isFebruary,
      skipped: false,
      skipReason: null,
      taxableSalaryBasis: gross,
      applicableSlabId: Number(flatRow.id),
      ruleVersion: flatRow.ruleVersion || 'LEGACY-STATELESS',
    };
  }

  static async applyPayrollAdjustments(prismaClient, employeeId, components, month, year) {
    const start = new Date(Date.UTC(year, month - 1, 1));
    const end = new Date(Date.UTC(year, month, 1));
    const [loans, reimbursements, oneTimeAdjustments] = await Promise.all([
      prismaClient.employeeLoan.findMany({ where: { employeeId, status: 'ACTIVE', startDate: { lte: end }, OR: [{ endDate: null }, { endDate: { gte: start } }] } }),
      prismaClient.employeeReimbursement.findMany({ where: { employeeId, status: 'APPROVED', payrollRecordId: null, claimDate: { gte: start, lt: end } } }),
      // One-time earnings/deductions queued for this employee: bonuses,
      // incentives, arrears, correction entries. Consumed by the payroll run
      // and linked back on settlement (payrollRecordId stays null until then).
      prismaClient.payrollOneTimeAdjustment.findMany({ where: { employeeId, payrollRecordId: null }, orderBy: { createdAt: 'asc' } }),
    ]);
    const result = [...components];
    const round = (value) => Math.round(value * 100) / 100;
    const add = (name, type, amount) => result.push({ salaryComponentId: null, name, type, amount: round(amount), sortOrder: 1000 + result.length });
    for (const loan of loans) add(`${loan.loanType === 'ADVANCE' ? 'Salary Advance' : 'Loan EMI'} #${loan.id}`, 'DEDUCTION', Math.min(Number(loan.emiAmount), Number(loan.outstandingAmount)));
    for (const reimbursement of reimbursements) add(reimbursement.componentCode ? `Reimbursement - ${reimbursement.componentCode}` : 'Reimbursement', 'EARNING', Number(reimbursement.amount));
    for (const adjustment of oneTimeAdjustments) {
      const isEarning = /EARNING/i.test(String(adjustment.type));
      add(
        `One-time ${isEarning ? 'earning' : 'deduction'} #${adjustment.id}`,
        isEarning ? 'EARNING' : 'DEDUCTION',
        Number(adjustment.amount),
      );
    }
    return {
      components: result,
      appliedAdjustments: {
        loanIds: loans.map((loan) => loan.id),
        reimbursementIds: reimbursements.map((claim) => claim.id),
        oneTimeAdjustmentIds: oneTimeAdjustments.map((adjustment) => adjustment.id),
      },
    };
  }

  static async settleApprovedPayrollAdjustments(prismaClient, payroll, actorId) {
    const loanDeductions = (payroll.components || [])
      .map((component) => ({ component, match: /(?:Loan EMI|Salary Advance) #(\d+)$/i.exec(component.name) }))
      .filter((row) => row.match);
    const start = new Date(Date.UTC(Number(payroll.year), Number(payroll.month) - 1, 1));
    const end = new Date(Date.UTC(Number(payroll.year), Number(payroll.month), 1));
    await prismaClient.$transaction(async (tx) => {
      for (const { component, match } of loanDeductions) {
        const loan = await tx.employeeLoan.findUnique({ where: { id: Number(match[1]) } });
        if (!loan || loan.status !== 'ACTIVE') continue;
        const amount = Math.min(Number(component.amount), Number(loan.outstandingAmount));
        if (amount <= 0) continue;
        const outstanding = Math.round((Number(loan.outstandingAmount) - amount) * 100) / 100;
        await tx.employeeLoanRepayment.create({ data: { loanId: loan.id, payrollRecordId: payroll.id, amount, paidOn: end } });
        await tx.employeeLoan.update({ where: { id: loan.id }, data: { outstandingAmount: outstanding, status: outstanding === 0 ? 'CLOSED' : 'ACTIVE' } });
      }
      await tx.employeeReimbursement.updateMany({
        where: { employeeId: payroll.employeeId, status: 'APPROVED', payrollRecordId: null, claimDate: { gte: start, lt: end } },
        data: { payrollRecordId: payroll.id },
      });
      // Settle one-time adjustments consumed by this record. The component
      // names encode `#<id>`, so we can link back exactly what was applied.
      const oneTimeMatches = (payroll.components || [])
        .map((component) => ({ component, match: /One-time (?:earning|deduction) #(\d+)$/i.exec(component.name || '') }))
        .filter((row) => row.match);
      for (const { match } of oneTimeMatches) {
        await tx.payrollOneTimeAdjustment.update({
          where: { id: Number(match[1]) },
          data: { payrollRecordId: payroll.id, appliedAt: new Date() },
        });
      }
    });
    await this.writePayrollAudit(prismaClient, { payrollRecordId: payroll.id, actorId, action: 'PAYROLL_ADJUSTMENTS_SETTLED', afterValue: { settledLoans: loanDeductions.map((row) => Number(row.match[1])) } });
  }

  // ---- Loans, advances and reimbursements ----

  static async listEmployeeLoans(reqUser, employeeId) {
    if (!this.canManagePayroll(reqUser)) throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view loans.', 403);
    return getPrisma().employeeLoan.findMany({ where: { employeeId: Number(employeeId) }, orderBy: { createdAt: 'desc' } });
  }

  static async createEmployeeLoan(reqUser, employeeId, data) {
    if (!this.canManagePayroll(reqUser)) throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to manage loans.', 403);
    const principal = Number(data.principalAmount); const emi = Number(data.emiAmount);
    if (!(principal > 0) || !(emi > 0) || emi > principal) throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Principal and EMI must be positive, and EMI cannot exceed principal.', 400);
    const prismaClient = getPrisma();
    const employee = await prismaClient.employeeProfile.findUnique({ where: { id: Number(employeeId) }, select: { id: true } });
    if (!employee) throw new AppError(AppErrorCodes.NOT_FOUND, 'Employee not found.', 404);
    const loan = await prismaClient.employeeLoan.create({ data: {
      employeeId: employee.id, loanType: data.loanType || 'LOAN', principalAmount: principal, outstandingAmount: principal,
      emiAmount: emi, startDate: new Date(data.startDate), endDate: data.endDate ? new Date(data.endDate) : null, createdBy: Number(reqUser.id),
    } });
    await this.writePayrollAudit(prismaClient, { actorId: reqUser.id, action: 'EMPLOYEE_LOAN_CREATED', afterValue: loan });
    return loan;
  }

  static async recordLoanRepayment(reqUser, loanId, data) {
    if (!this.canManagePayroll(reqUser)) throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to record loan repayments.', 403);
    const prismaClient = getPrisma();
    const loan = await prismaClient.employeeLoan.findUnique({ where: { id: Number(loanId) } });
    if (!loan || loan.status !== 'ACTIVE') throw new AppError(AppErrorCodes.NOT_FOUND, 'Active loan not found.', 404);
    const amount = Number(data.amount);
    if (!(amount > 0) || amount > Number(loan.outstandingAmount)) throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Repayment amount is invalid.', 400);
    const outstanding = Math.round((Number(loan.outstandingAmount) - amount) * 100) / 100;
    const [repayment, updated] = await prismaClient.$transaction([
      prismaClient.employeeLoanRepayment.create({ data: { loanId: loan.id, payrollRecordId: data.payrollRecordId ? Number(data.payrollRecordId) : null, amount, paidOn: data.paidOn ? new Date(data.paidOn) : new Date() } }),
      prismaClient.employeeLoan.update({ where: { id: loan.id }, data: { outstandingAmount: outstanding, status: outstanding === 0 ? 'CLOSED' : 'ACTIVE' } }),
    ]);
    await this.writePayrollAudit(prismaClient, { actorId: reqUser.id, action: 'LOAN_REPAYMENT_RECORDED', beforeValue: loan, afterValue: updated });
    return { repayment, loan: updated };
  }

  static async listReimbursements(reqUser, { employeeId, status } = {}) {
    if (!this.canManagePayroll(reqUser)) throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view reimbursements.', 403);
    const where = {}; if (employeeId) where.employeeId = Number(employeeId); if (status) where.status = status;
    return getPrisma().employeeReimbursement.findMany({ where, orderBy: { claimDate: 'desc' } });
  }

  static async createReimbursement(reqUser, data) {
    if (!this.canManagePayroll(reqUser)) throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to manage reimbursements.', 403);
    const amount = Number(data.amount); if (!(amount > 0)) throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Reimbursement amount must be positive.', 400);
    const prismaClient = getPrisma();
    const claim = await prismaClient.employeeReimbursement.create({ data: { employeeId: Number(data.employeeId), componentCode: data.componentCode || null, claimDate: new Date(data.claimDate), amount, description: data.description || null, receiptPath: data.receiptPath || null } });
    await this.writePayrollAudit(prismaClient, { actorId: reqUser.id, action: 'REIMBURSEMENT_CREATED', afterValue: claim });
    return claim;
  }

  static async reviewReimbursement(reqUser, id, approve) {
    if (!this.canManagePayroll(reqUser)) throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to review reimbursements.', 403);
    const prismaClient = getPrisma(); const before = await prismaClient.employeeReimbursement.findUnique({ where: { id: Number(id) } });
    if (!before || before.status !== 'PENDING') throw new AppError(AppErrorCodes.CONFLICT, 'Only pending reimbursement claims can be reviewed.', 409);
    const updated = await prismaClient.employeeReimbursement.update({ where: { id: before.id }, data: { status: approve ? 'APPROVED' : 'REJECTED', approvedBy: Number(reqUser.id), approvedAt: new Date() } });
    await this.writePayrollAudit(prismaClient, { actorId: reqUser.id, action: approve ? 'REIMBURSEMENT_APPROVED' : 'REIMBURSEMENT_REJECTED', beforeValue: before, afterValue: updated });
    return updated;
  }

  static async writePayrollAudit(prismaClient, { payrollRecordId = null, payrollPeriodId = null, actorId = null, action, reason = null, beforeValue = null, afterValue = null }) {
    return prismaClient.payrollAuditLog.create({ data: {
      payrollRecordId, payrollPeriodId, actorId: actorId == null ? null : Number(actorId), action, reason,
      beforeValue: beforeValue ? JSON.stringify(beforeValue) : null,
      afterValue: afterValue ? JSON.stringify(afterValue) : null,
    } });
  }

  // ---- Helpers ----

  // `payrollRecord.employeeId` is the employeeProfile.id (INT), NOT the user.id
  // that arrives on the request. For an EMPLOYEE, resolve their own profile
  // id and compare that, otherwise a valid self-request is rejected with 403.
  static async authorizePayrollAccess(reqUser, payrollRecord) {
    // Compare ids as strings: payroll records carry the INT profile id, but
    // callers/tests may supply or mock string identifiers.
    if ([Role.SUPER_ADMIN, Role.HR_ADMIN].includes(reqUser?.role)) {
      return;
    }
    if (reqUser?.role === Role.EMPLOYEE) {
      const profile = await this.getEmployeeProfileId(reqUser.id);
      if (!profile || String(profile.id) !== String(payrollRecord.employeeId)) {
        throw new AppError(AppErrorCodes.FORBIDDEN, 'You can only access your own payroll records.', 403);
      }
      return;
    }
    throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to access payroll records.', 403);
  }

  static isValidMonthYear(month, year) {
    return Number.isInteger(month) && month >= 1 && month <= 12 &&
           Number.isInteger(year) && year >= 2000 && year <= 2100;
  }

  // The effective-dated revision chain means an employee can own several
  // structures over time, but only ONE open structure (active, no end date)
  // at any point. Every payroll-path lookup must resolve that open structure,
  // never `findUnique({ where: { employeeId } })` — employeeId is no longer
  // unique on salary_structures.
  static async findOpenSalaryStructure(prismaClient, employeeId, extra = {}) {
    return prismaClient.salaryStructure.findFirst({
      where: {
        employeeId: Number(employeeId),
        isActive: true,
        OR: [
          { effectiveTo: null },
          { effectiveTo: { gte: new Date() } },
        ],
      },
      orderBy: [{ effectiveFrom: 'desc' }],
      ...extra,
    });
  }

  static async computeComponents(prismaClient, salaryStructure, month, year) {
    const source = salaryStructure.components.filter((component) => component.isActive !== false);
    this.validateStructureComponents(source);
    const values = {
      CTC: Number(salaryStructure.monthlyCTC) || 0,
      MONTHLY_CTC: Number(salaryStructure.monthlyCTC) || 0,
      ANNUAL_CTC: (Number(salaryStructure.monthlyCTC) || 0) * 12,
    };
    const pending = new Map(source.map((component) => [PayrollFormulaEngine.identifierFor(component.name), component]));
    const components = [];
    const round = (value) => Math.round((Number(value) || 0) * 100) / 100;

    // GROSS = total earnings, settled only once every EARNING component has
    // resolved, so a DEDUCTION written "Gross*0.75%" (ESIC etc.) never reads
    // a half-finished total.
    const refreshGross = () => {
      const earningsRemaining = [...pending.values()].filter((c) => c.type === 'EARNING').length;
      if (earningsRemaining === 0) {
        const gross = components.filter((c) => c.type === 'EARNING').reduce((sum, c) => sum + Number(c.amount), 0);
        values.GROSS = round(gross);
      }
    };
    refreshGross();
    // Resolve components in dependency order. A prior validation guarantees
    // that this cannot loop forever and gives HR a useful error before save.
    while (pending.size) {
      let progressed = false;
      refreshGross();
      for (const [key, sc] of pending) {
        const type = sc.calculationType || 'FIXED';
        const dependencies = type === 'FORMULA' ? PayrollFormulaEngine.dependencies(sc.formula) : [];
        if (dependencies.some((dependency) => values[dependency] === undefined)) continue;
        let amount;
        if (type === 'PERCENTAGE_OF_CTC') amount = values.MONTHLY_CTC * (Number(sc.percentage) || 0) / 100;
        else if (type === 'PERCENTAGE_OF_BASIC') amount = (values.BASIC || values.BASIC_SALARY || 0) * (Number(sc.percentage) || 0) / 100;
        else if (type === 'FORMULA') amount = PayrollFormulaEngine.evaluate(sc.formula, values);
        else if (type === 'BALANCE') {
          const existing = components.filter((item) => item.type === sc.type).reduce((sum, item) => sum + item.amount, 0);
          amount = sc.type === 'EARNING' ? values.MONTHLY_CTC - existing : 0;
        } else amount = Number(sc.amount) || 0;
        amount = round(amount);
        if (amount < 0 && type === 'BALANCE') throw new AppError(AppErrorCodes.VALIDATION_ERROR, `Balance component "${sc.name}" would be negative.`, 400);
        values[key] = amount;
        // Short-code alias (e.g. BASIC -> BASIC) so a sibling formula written
        // against the payhead code resolves during a payroll run, matching the
        // calculate/preview paths.
        const codeUpper = String(sc.payheadCode || sc.name || '').toUpperCase();
        if (codeUpper && !(codeUpper in values)) values[codeUpper] = amount;
        components.push({ salaryComponentId: sc.id, name: sc.name, type: sc.type, amount, sortOrder: sc.sortOrder });
        pending.delete(key);
        progressed = true;
      }
      if (!progressed) throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Unable to resolve salary component dependencies.', 400);
    }
    return components;
  }

  static validateStructureComponents(components) {
    const seen = new Set();
    const graph = new Map();
    // The resolver stores each computed value under BOTH its name identifier
    // ("Basic Salary" -> BASIC_SALARY) and its payhead short code (BASIC), so
    // a formula may reference either. Validate against the union of both.
    const names = new Set(components.map((component) => PayrollFormulaEngine.identifierFor(component.name)));
    const references = new Set(names);
    for (const component of components) {
      const code = String(component.payheadCode || '').trim().toUpperCase();
      if (code) references.add(code);
    }
    // GROSS is a built-in keyword (total of the EARNING components), not a
    // component reference — allow formulas like "Gross*0.75%". It maps to no
    // component, so it adds no cycle edges.
    references.add('GROSS');
    let balanceEarnings = 0;
    for (const component of components) {
      const key = PayrollFormulaEngine.identifierFor(component.name);
      if (!key || seen.has(key)) throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Each salary component must have a unique name.', 400);
      seen.add(key);
      const kind = component.calculationType || 'FIXED';
      if (kind === 'BALANCE' && component.type === 'EARNING') balanceEarnings += 1;
      if (balanceEarnings > 1) throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Only one earning balance component is allowed.', 400);
      const dependencies = kind === 'FORMULA' ? PayrollFormulaEngine.dependencies(component.formula) : [];
      if (kind === 'FORMULA') {
        const unknown = dependencies.filter((dependency) => !references.has(dependency));
        if (unknown.length) throw new AppError(AppErrorCodes.VALIDATION_ERROR, `Unknown component reference(s) in ${component.name}: ${unknown.join(', ')}`, 400);
        // Supply harmless values for every known reference so validation
        // checks the whole expression, rather than stopping at its first
        // component identifier.
        try {
          PayrollFormulaEngine.evaluate(component.formula, Object.fromEntries([
            ['CTC', 1], ['MONTHLY_CTC', 1], ['ANNUAL_CTC', 12],
            ...[...references].map((ref) => [ref, 1]),
          ]));
        } catch (error) {
          throw new AppError(AppErrorCodes.VALIDATION_ERROR, `Invalid formula for ${component.name}: ${error.message}`, 400);
        }
      }
      // Cycle edges follow each reference to the node the resolver will key it
      // under: a short-code reference maps to that payhead's name-identifier
      // node; a name reference is its own node.
      graph.set(key, dependencies
        .filter((dependency) => references.has(dependency))
        .map((dependency) => {
          if (names.has(dependency)) return dependency;
          const target = components.find((c) => String(c.payheadCode || '').trim().toUpperCase() === dependency);
          return target ? PayrollFormulaEngine.identifierFor(target.name) : null;
        })
        .filter(Boolean));
    }
    const visiting = new Set(); const visited = new Set();
    const visit = (key) => {
      if (visiting.has(key)) throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'Circular salary component formula dependency detected.', 400);
      if (visited.has(key)) return;
      visiting.add(key); (graph.get(key) || []).forEach(visit); visiting.delete(key); visited.add(key);
    };
    [...graph.keys()].forEach(visit);
  }

  static formatPayrollRecord(payroll) {
    return {
      id: payroll.id,
      employeeId: payroll.employeeId,
      salaryStructureId: payroll.salaryStructureId,
      periodId: payroll.periodId ?? null,
      month: payroll.month,
      year: payroll.year,
      status: payroll.status,
      grossEarnings: payroll.grossEarnings,
      totalDeductions: payroll.totalDeductions,
      netPay: payroll.netPay,
      preparedBy: payroll.preparedBy,
      preparedAt: payroll.preparedAt,
      submittedAt: payroll.submittedAt,
      approvedBy: payroll.approvedBy,
      approvedAt: payroll.approvedAt,
      rejectionReason: payroll.rejectionReason,
      reviewComment: payroll.reviewComment ?? null,
      lockedAt: payroll.lockedAt ?? null,
      lockedBy: payroll.lockedBy ?? null,
      paidAt: payroll.paidAt ?? null,
      createdAt: payroll.createdAt,
      components: payroll.components || [],
      attendanceSummary: payroll.inputSnapshot
        ? (() => {
            let adjAtt = null;
            try {
              adjAtt = payroll.adjustmentsJson ? JSON.parse(payroll.adjustmentsJson)?.attendance : null;
            } catch { /* ignore */ }
            return {
              workingDays: Number(payroll.inputSnapshot.workingDays),
              presentDays: Number(payroll.inputSnapshot.presentDays),
              paidLeaveDays: Number(payroll.inputSnapshot.paidLeaveDays),
              plDays: Number(adjAtt?.plDays ?? 0),
              slDays: Number(adjAtt?.slDays ?? 0),
              coDays: Number(adjAtt?.coDays ?? 0),
              lopDays: Number(payroll.inputSnapshot.lopDays),
              halfDays: Number(payroll.inputSnapshot.halfDays),
              prorationFactor: Number(payroll.inputSnapshot.prorationFactor),
            };
          })()
        : null,
    };
  }

  static formatPayslip(payslip) {
    return {
      id: payslip.id,
      payrollRecordId: payslip.payrollRecordId,
      employeeId: payslip.employeeId,
      month: payslip.month,
      year: payslip.year,
      pdfPath: payslip.pdfPath,
      generatedBy: payslip.generatedBy,
      generatedAt: payslip.generatedAt,
      payroll: payslip.payrollRecord ? this.formatPayrollRecord(payslip.payrollRecord) : null,
    };
  }

  // ---- Dashboard Stats ----

  /**
   * PF / ESIC deduction report for a month. Sums the statutory components
   * (employee deductions + employer contributions) across every non-draft
   * payroll record of the period and breaks them down per employee, so HR can
   * hand a single sheet to PF/ESIC reconciliation.
   */
  static async getStatutoryDeductionReport(reqUser, { month, year }) {
    if (!this.canManagePayroll(reqUser)) {
      throw new AppError(AppErrorCodes.FORBIDDEN, 'You do not have permission to view payroll reports.', 403);
    }
    if (!this.isValidMonthYear(Number(month), Number(year))) {
      throw new AppError(AppErrorCodes.VALIDATION_ERROR, 'A valid month and year are required.', 400);
    }
    const prismaClient = getPrisma();

    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT pc.payrollRecordId, pc.name, pc.type, pc.amount,
              pr.status, pr.employeeId, ep.employeeCode, e.name AS employeeName
       FROM payroll_components pc
       JOIN payroll_records pr ON pr.id = pc.payrollRecordId
       LEFT JOIN employee_profiles ep ON ep.id = pr.employeeId
       LEFT JOIN employees e ON e.userId = ep.userId
       WHERE pr.month = ? AND pr.year = ?
         AND pr.status IN ('PENDING_APPROVAL', 'APPROVED', 'LOCKED', 'PAID')
         AND (LOWER(pc.name) LIKE '%pf%' OR LOWER(pc.name) LIKE '%provident%' OR LOWER(pc.name) LIKE '%esi%')`,
      Number(month), Number(year)
    );

    const byEmployee = new Map();
    let totals = { pfEmployee: 0, esiEmployee: 0, pfEmployer: 0, esiEmployer: 0, totalDeductions: 0, totalEmployer: 0 };
    const round2 = (v) => Math.round(v * 100) / 100;

    for (const row of rows || []) {
      const key = String(row.employeeId);
      let emp = byEmployee.get(key);
      if (!emp) {
        emp = {
          employeeId: key,
          employeeCode: row.employeeCode || '',
          employeeName: row.employeeName || '',
          pfEmployee: 0, esiEmployee: 0, pfEmployer: 0, esiEmployer: 0,
          totalDeduction: 0, totalEmployer: 0,
        };
        byEmployee.set(key, emp);
      }
      const amount = Number(row.amount) || 0;
      const name = String(row.name || '');
      const isEmployer = row.type === 'MEMO' || /employer/i.test(name);
      const isPf = /\bpf\b|provident/i.test(name);
      const isEsi = /\besi/i.test(name);
      if (isPf) {
        if (isEmployer) emp.pfEmployer = round2(emp.pfEmployer + amount);
        else if (row.type === 'DEDUCTION') emp.pfEmployee = round2(emp.pfEmployee + amount);
      } else if (isEsi) {
        if (isEmployer) emp.esiEmployer = round2(emp.esiEmployer + amount);
        else if (row.type === 'DEDUCTION') emp.esiEmployee = round2(emp.esiEmployee + amount);
      }
    }

    const employees = Array.from(byEmployee.values());
    for (const emp of employees) {
      emp.totalDeduction = round2(emp.pfEmployee + emp.esiEmployee);
      emp.totalEmployer = round2(emp.pfEmployer + emp.esiEmployer);
    }
    employees.sort((a, b) => String(a.employeeCode).localeCompare(String(b.employeeCode)));

    for (const emp of employees) {
      totals.pfEmployee = round2(totals.pfEmployee + emp.pfEmployee);
      totals.esiEmployee = round2(totals.esiEmployee + emp.esiEmployee);
      totals.pfEmployer = round2(totals.pfEmployer + emp.pfEmployer);
      totals.esiEmployer = round2(totals.esiEmployer + emp.esiEmployer);
    }
    totals.totalDeductions = round2(totals.pfEmployee + totals.esiEmployee);
    totals.totalEmployer = round2(totals.pfEmployer + totals.esiEmployer);

    return { month: Number(month), year: Number(year), employees, totals };
  }

  static async getDashboardStats(reqUser) {
    if (!this.canManagePayroll(reqUser)) {
      return null;
    }

    const prismaClient = getPrisma();

    const currentMonth = new Date().getMonth() + 1;
    const currentYear = new Date().getFullYear();

    const [totalStructures, pendingApproval, approvedThisMonth, totalEmployees] =
      await Promise.all([
        prismaClient.salaryStructure.count({ where: { isActive: true } }),
        prismaClient.payrollRecord.count({ where: { status: 'PENDING_APPROVAL' } }),
        prismaClient.payrollRecord.count({
          where: { status: 'APPROVED', month: currentMonth, year: currentYear },
        }),
        prismaClient.employeeProfile.count({ where: { status: 'ACTIVE' } }),
      ]);

    return {
      totalSalaryStructures: totalStructures,
      pendingApproval,
      approvedThisMonth,
      totalEmployees,
    };
  }

  static async getMyPayrollSummary(reqUser) {
    const profile = await this.getEmployeeProfileId(reqUser.id);
    if (!profile) {
      return null;
    }

    const prismaClient = getPrisma();

    const structure = await this.findOpenSalaryStructure(prismaClient, profile.id);

    if (!structure) {
      return null;
    }

    const latestPayroll = await prismaClient.payrollRecord.findFirst({
      where: { employeeId: profile.id, status: 'APPROVED' },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
    });

    // Employee self-service summary intentionally excludes CTC (monthly and
    // annual). Only the latest payroll's net pay and status are exposed.
    return {
      currency: structure.currency,
      latestPayroll: latestPayroll ? this.formatPayrollRecord(latestPayroll) : null,
    };
  }
}

module.exports = { PayrollService };
