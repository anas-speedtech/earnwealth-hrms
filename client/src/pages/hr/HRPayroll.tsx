import { useState, useEffect, useCallback } from 'react';
import DashboardShell from '../../components/layout/DashboardShell';
import Header from '../../components/layout/Header';
import { useAuth } from '../../contexts/AuthContext';
import { payrollService, SalaryStructureItem, SalaryComponentItem, PayrollRecordItem, SalaryPayhead, PayrollPeriod, OneTimeAdjustment } from '../../services/payroll.service';
import { organizationService, Employee } from '../../services/organization.service';
import toast from 'react-hot-toast';

type Tab = 'salary-structures' | 'prepare-payroll' | 'salary-headers' | 'review' | 'period-lifecycle';

// The period state machine mirrors the server (PayrollService.PERIOD_TRANSITIONS).
// LOCKED -> APPROVED is the authorized-unlock path (requires a reason).
const PERIOD_FLOW: { from: string; to: PayrollPeriod['status']; label: string; unlock?: boolean }[] = [
  { from: 'DRAFT', to: 'CALCULATED', label: 'Mark Calculated' },
  { from: 'CALCULATED', to: 'UNDER_REVIEW', label: 'Send to HR Review' },
  { from: 'UNDER_REVIEW', to: 'PENDING_APPROVAL', label: 'Submit for Approval' },
  { from: 'UNDER_REVIEW', to: 'CALCULATED', label: 'Send Back to Calculation' },
  { from: 'PENDING_APPROVAL', to: 'APPROVED', label: 'Approve' },
  { from: 'APPROVED', to: 'LOCKED', label: 'Lock' },
  { from: 'LOCKED', to: 'PAID', label: 'Mark Paid' },
  { from: 'LOCKED', to: 'APPROVED', label: 'Unlock (authorized)', unlock: true },
];

const PAYROLL_STATUSES = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED'] as const;

export default function HRPayrollPage() {
  const { user, logout } = useAuth();
  const [activeTab, setActiveTab] = useState<Tab>('prepare-payroll');

  // Salary Structures
  const [structures, setStructures] = useState<SalaryStructureItem[]>([]);
  const [selectedEmployee, setSelectedEmployee] = useState<Employee | null>(null);
  const [selectedStructure, setSelectedStructure] = useState<SalaryStructureItem | null>(null);
  const [structureLoading, setStructureLoading] = useState(false);

  // Employees for search
  const [employeeSearch, setEmployeeSearch] = useState('');
  const [employeeResults, setEmployeeResults] = useState<Employee[]>([]);
  const [_departments, _setDepartments] = useState<unknown[]>([]);

  // Structure form
  const [showStructureForm, setShowStructureForm] = useState(false);
  const [editingStructure, setEditingStructure] = useState<SalaryStructureItem | null>(null);
  const [structureFormData, setStructureFormData] = useState({
    monthlyCTC: '',
    currency: 'INR',
    effectiveFrom: '',
    effectiveTo: '',
  });
  const [structureComponents, setStructureComponents] = useState<SalaryComponentItem[]>([]);
  const [structureSaving, setStructureSaving] = useState(false);

  // Salary headers (payhead catalog)
  const [payheads, setPayheads] = useState<SalaryPayhead[]>([]);
  const [payheadsLoading, setPayheadsLoading] = useState(false);
  const [payheadForm, setPayheadForm] = useState({ code: '', name: '', type: 'EARNING' as 'EARNING' | 'DEDUCTION', description: '', sortOrder: '' });
  const [payheadSaving, setPayheadSaving] = useState(false);

  // Payroll Preparation
  const [payrollMonth, setPayrollMonth] = useState(new Date().getMonth() + 1);
  const [payrollYear, setPayrollYear] = useState(new Date().getFullYear());
  const [payrollRecords, setPayrollRecords] = useState<PayrollRecordItem[]>([]);
  const [payrollLoading, setPayrollLoading] = useState(false);
  const [payrollFilter, setPayrollFilter] = useState('');
  const [payrollStatusFilter, setPayrollStatusFilter] = useState('');
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [draftActionId, setDraftActionId] = useState<string | null>(null);
  const [allEmployees, setAllEmployees] = useState<Employee[]>([]);
  const [addEmployeeId, setAddEmployeeId] = useState('');
  const [addEmployeeBusy, setAddEmployeeBusy] = useState(false);
  const [bulkSkipped, setBulkSkipped] = useState<Array<{ employeeId: string; label: string; reason: string }>>([]);
  const [_editingComponentsId, _setEditingComponentsId] = useState<string | null>(null);

  // Detail panel: clicked employee row, editable payout
  const [detailRecord, setDetailRecord] = useState<PayrollRecordItem | null>(null);
  const [detailComponents, setDetailComponents] = useState<PayrollRecordItem['components']>([]);
  const [detailSaving, setDetailSaving] = useState(false);
  const [detailDirty, setDetailDirty] = useState(false);
  const [addHeaderCode, setAddHeaderCode] = useState('');
  const [addHeaderAmount, setAddHeaderAmount] = useState('');
  const [removedComponentIds, setRemovedComponentIds] = useState<string[]>([]);

  // Period-level lock dialog (password confirmation)
  const [lockDialogOpen, setLockDialogOpen] = useState(false);
  const [lockPassword, setLockPassword] = useState('');
  const [lockBusy, setLockBusy] = useState(false);
  const [lockError, setLockError] = useState('');

  // Period-level reopen dialog
  const [reopenDialogOpen, setReopenDialogOpen] = useState(false);
  const [reopenReason, setReopenReason] = useState('');
  const [reopenBusy, setReopenBusy] = useState(false);

  // Bulk payslip generation
  const [payslipGenBusy, setPayslipGenBusy] = useState(false);
  const [payslipGenResult, setPayslipGenResult] = useState<{ generated: number; skipped: number } | null>(null);

  // Fetch salary structure when employee selected
  useEffect(() => {
    if (!selectedEmployee) {
      setSelectedStructure(null);
      return;
    }
    setStructureLoading(true);
    payrollService
      .getSalaryStructure(selectedEmployee.id)
      .then(setSelectedStructure)
      .catch(() => setSelectedStructure(null))
      .finally(() => setStructureLoading(false));
  }, [selectedEmployee]);

  // Search employees
  useEffect(() => {
    if (!employeeSearch || employeeSearch.length < 2) {
      setEmployeeResults([]);
      return;
    }
    const timer = setTimeout(async () => {
      try {
        const result = await organizationService.getEmployees({ search: employeeSearch, page: 1 });
        setEmployeeResults(result.data);
      } catch {
        // ignore
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [employeeSearch]);

  // Fetch payroll records (all pages so >20 employees are never hidden)
  const fetchPayrollRecords = useCallback(async () => {
    setPayrollLoading(true);
    try {
      const baseParams: Record<string, unknown> = { month: payrollMonth, year: payrollYear };
      if (payrollFilter) baseParams.search = payrollFilter;
      if (payrollStatusFilter) baseParams.status = payrollStatusFilter;
      const first = await payrollService.listPayrolls({ ...baseParams, page: 1 });
      const combined = [...first.payrolls];
      const totalPages = first.pagination?.pages || 1;
      for (let p = 2; p <= totalPages; p += 1) {
        const next = await payrollService.listPayrolls({ ...baseParams, page: p });
        combined.push(...next.payrolls);
      }
      setPayrollRecords(combined);
    } catch {
      toast.error('Failed to load payroll records.');
    } finally {
      setPayrollLoading(false);
    }
  }, [payrollMonth, payrollYear, payrollFilter, payrollStatusFilter]);

  // Fetch salary structures list (all pages)
  const fetchStructures = useCallback(async () => {
    setStructureLoading(true);
    try {
      const first = await payrollService.listSalaryStructures({ page: 1 });
      const combined = [...first.structures];
      const totalPages = first.pagination?.pages || 1;
      for (let p = 2; p <= totalPages; p += 1) {
        const next = await payrollService.listSalaryStructures({ page: p });
        combined.push(...next.structures);
      }
      setStructures(combined);
    } catch {
      toast.error('Failed to load salary structures.');
    } finally {
      setStructureLoading(false);
    }
  }, []);

  useEffect(() => {
    if (activeTab === 'prepare-payroll') {
      fetchPayrollRecords();
      fetchStructures();
    }
  }, [activeTab, fetchPayrollRecords, fetchStructures]);

  useEffect(() => {
    if (activeTab === 'salary-structures') {
      fetchStructures();
    }
  }, [activeTab, fetchStructures]);

  // Load the payhead catalog (also feeds the salary-structure form)
  const fetchPayheads = useCallback(async () => {
    setPayheadsLoading(true);
    try {
      const result = await payrollService.listPayheads({ activeOnly: false });
      setPayheads(result);
    } catch {
      toast.error('Failed to load salary headers.');
    } finally {
      setPayheadsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (activeTab === 'salary-headers' || activeTab === 'salary-structures' || activeTab === 'prepare-payroll') {
      fetchPayheads();
    }
  }, [activeTab, fetchPayheads]);

  const handleCreatePayhead = async () => {
    if (!payheadForm.code.trim() || !payheadForm.name.trim()) {
      toast.error('Payhead code and name are required.');
      return;
    }
    setPayheadSaving(true);
    try {
      await payrollService.createPayhead({
        code: payheadForm.code.trim().toUpperCase(),
        name: payheadForm.name.trim(),
        type: payheadForm.type,
        description: payheadForm.description.trim() || undefined,
        sortOrder: payheadForm.sortOrder ? Number(payheadForm.sortOrder) : 0,
      });
      toast.success('Salary header added.');
      setPayheadForm({ code: '', name: '', type: 'EARNING', description: '', sortOrder: '' });
      fetchPayheads();
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to add salary header.';
      toast.error(message);
    } finally {
      setPayheadSaving(false);
    }
  };

  const handleTogglePayhead = async (payhead: SalaryPayhead) => {
    try {
      await payrollService.updatePayhead(payhead.id, { isActive: !payhead.isActive });
      fetchPayheads();
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to update salary header.';
      toast.error(message);
    }
  };

  const handleDeletePayhead = async (payhead: SalaryPayhead) => {
    if (!confirm(`Remove "${payhead.name}"? It will be hidden from the list while preserving existing salary structures and past payroll records.`)) return;
    try {
      await payrollService.deletePayhead(payhead.id);
      toast.success(`"${payhead.name}" removed.`);
      fetchPayheads();
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to remove salary header.';
      toast.error(message);
    }
  };

  // ---- Payroll period lifecycle + one-time adjustments ----
  const [periods, setPeriods] = useState<PayrollPeriod[]>([]);
  const [periodsLoading, setPeriodsLoading] = useState(false);
  const [periodBusy, setPeriodBusy] = useState<number | null>(null);
  const [adjustments, setAdjustments] = useState<OneTimeAdjustment[]>([]);
  const [adjustmentsLoading, setAdjustmentsLoading] = useState(false);
  const [adjustmentForm, setAdjustmentForm] = useState({ employeeId: '', type: 'BONUS' as OneTimeAdjustment['type'], amount: '', reason: '' });
  const [adjustmentSaving, setAdjustmentSaving] = useState(false);

  const fetchPeriods = useCallback(async (month: number, year: number) => {
    setPeriodsLoading(true);
    try {
      const period = await payrollService.getOrCreatePayrollPeriod({ month, year });
      setPeriods((prev) => [...prev.filter((p) => !(p.month === month && p.year === year)), period]);
    } catch {
      toast.error('Failed to load the payroll period.');
    } finally {
      setPeriodsLoading(false);
    }
  }, []);

  const fetchAdjustments = useCallback(async () => {
    setAdjustmentsLoading(true);
    try {
      setAdjustments(await payrollService.listOneTimeAdjustments({ status: 'PENDING' }));
    } catch {
      toast.error('Failed to load one-time adjustments.');
    } finally {
      setAdjustmentsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (activeTab === 'period-lifecycle') {
      fetchPeriods(payrollMonth, payrollYear);
      fetchAdjustments();
      if (allEmployees.length === 0) {
        organizationService.getEmployees({ page: 1 }).then((r) => setAllEmployees(r.data || [])).catch(() => {});
      }
    }
  }, [activeTab, payrollMonth, payrollYear, fetchPeriods, fetchAdjustments, allEmployees.length]);

  const handlePeriodTransition = async (period: PayrollPeriod, to: PayrollPeriod['status'], unlock: boolean) => {
    setPeriodBusy(period.id);
    try {
      let reason = '';
      if (unlock) {
        const entered = window.prompt('A locked period can only be reopened with a recorded reason. Enter the correction reason:');
        if (entered === null) return;
        reason = entered.trim();
      }
      const updated = await payrollService.transitionPayrollPeriod(period.id, to, reason);
      setPeriods((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      toast.success(unlock ? `Period unlocked: ${reason}` : `Period is now ${to}.`);
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to update the period.';
      toast.error(message);
    } finally {
      setPeriodBusy(null);
    }
  };

  const handleRecordReview = async (period: PayrollPeriod, gate: 'HR_REVIEW' | 'FINANCE_REVIEW') => {
    setPeriodBusy(period.id);
    try {
      const updated = await payrollService.recordPayrollPeriodReview(period.id, gate);
      setPeriods((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      toast.success(`${gate === 'HR_REVIEW' ? 'HR' : 'Finance'} review recorded for the period.`);
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to record the review.';
      toast.error(message);
    } finally {
      setPeriodBusy(null);
    }
  };

  const handleCreateAdjustment = async () => {
    const employeeId = parseInt(adjustmentForm.employeeId, 10);
    const amount = parseFloat(adjustmentForm.amount);
    if (!employeeId || !Number.isFinite(amount) || amount <= 0) {
      toast.error('Provide a valid employee ID and a positive amount.');
      return;
    }
    setAdjustmentSaving(true);
    try {
      await payrollService.createOneTimeAdjustment({
        employeeId,
        type: adjustmentForm.type,
        amount,
        reason: adjustmentForm.reason || null,
      });
      toast.success('One-time adjustment queued for the next payroll run.');
      setAdjustmentForm((f) => ({ ...f, amount: '', reason: '' }));
      fetchAdjustments();
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to create the adjustment.';
      toast.error(message);
    } finally {
      setAdjustmentSaving(false);
    }
  };

  const currentPeriod = periods.find((p) => p.month === payrollMonth && p.year === payrollYear) || null;

  // Create/update salary structure
  const handleSaveStructure = async () => {
    if (!selectedEmployee) return;
    const ctc = parseFloat(structureFormData.monthlyCTC);
    if (!ctc || ctc <= 0) {
      toast.error('Monthly CTC must be a positive number.');
      return;
    }

    setStructureSaving(true);
    try {
      const validComponents = structureComponents.filter((c) => {
        if (!c.name.trim() || !c.type) return false;
        if (c.calculationType === 'FORMULA') return Boolean(c.formula?.trim());
        if (c.calculationType === 'BALANCE') return true;
        if (c.calculationType === 'PERCENTAGE_OF_CTC' || c.calculationType === 'PERCENTAGE_OF_BASIC') {
          return Number(c.percentage) >= 0;
        }
        return Number(c.amount) >= 0;
      });

      if (editingStructure) {
        await payrollService.updateSalaryStructure(editingStructure.id, {
          monthlyCTC: ctc,
          currency: structureFormData.currency,
          effectiveFrom: structureFormData.effectiveFrom || undefined,
          effectiveTo: structureFormData.effectiveTo || null,
        });
        toast.success('Salary structure updated.');
      } else {
        await payrollService.createSalaryStructure({
          employeeId: selectedEmployee.id,
          monthlyCTC: ctc,
          currency: structureFormData.currency,
          isActive: true,
          effectiveFrom: structureFormData.effectiveFrom || new Date().toISOString().split('T')[0],
          effectiveTo: structureFormData.effectiveTo || null,
          components: validComponents.map((c) => ({
            name: c.name,
            description: c.description ?? undefined,
            type: c.type,
            calculationType: c.calculationType || 'FIXED',
            amount: c.calculationType === 'FIXED' ? Number(c.amount || 0) : null,
            percentage: c.calculationType.startsWith('PERCENTAGE') ? Number(c.percentage || 0) : null,
            formula: c.formula,
            sortOrder: c.sortOrder || 0,
            isActive: c.isActive ?? true,
          })),
        });
        toast.success('Salary structure created.');
      }

      setShowStructureForm(false);
      setEditingStructure(null);
      setSelectedEmployee(null);
      setSelectedStructure(null);
      setStructureComponents([]);
      setStructureFormData({ monthlyCTC: '', currency: 'INR', effectiveFrom: '', effectiveTo: '' });
      if (activeTab === 'salary-structures') fetchStructures();
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to save.';
      toast.error(message);
    } finally {
      setStructureSaving(false);
    }
  };

  // Bulk create payroll
  const handleBulkCreate = async () => {
    try {
      setBulkSkipped([]);
      const firstPage = await organizationService.getEmployees({ page: 1, status: 'ACTIVE' });
      const activeEmployees = [...firstPage.data];
      const totalPages = firstPage.pagination?.pages || 1;
      for (let p = 2; p <= totalPages; p += 1) {
        const next = await organizationService.getEmployees({ page: p, status: 'ACTIVE' });
        activeEmployees.push(...next.data);
      }
      if (activeEmployees.length === 0) {
        toast.error('No active employees found.');
        return;
      }
      const empById = new Map(activeEmployees.map((e) => [String(e.id), e]));
      const { meta } = await payrollService.bulkCreatePayroll({
        employeeIds: activeEmployees.map((e) => e.id),
        month: payrollMonth,
        year: payrollYear,
        applyAttendanceProration: true,
      });
      const actionableSkipped = (meta.skipped || [])
        .filter((s) => s.code !== 'PAYROLL_ALREADY_EXISTS')
        .map((s) => {
          const emp = empById.get(String(s.employeeId));
          const name = emp ? `${emp.firstName || ''} ${emp.lastName || ''}`.trim() : '';
          const label = emp
            ? `${name || `Employee #${s.employeeId}`}${emp.employeeCode ? ` (${emp.employeeCode})` : ''}`
            : `Employee #${s.employeeId}`;
          return { employeeId: String(s.employeeId), label, reason: s.reason };
        });
      setBulkSkipped(actionableSkipped);

      if (meta.createdCount > 0 && meta.skippedCount > 0) {
        toast.success(`Created ${meta.createdCount} payroll record(s). Skipped ${meta.skippedCount} (see details below).`);
      } else if (meta.createdCount > 0) {
        toast.success(`Payroll created for ${meta.createdCount} employee(s).`);
      } else if (meta.skippedCount > 0) {
        toast(`No new payroll records created (${meta.skippedCount} skipped).`);
      }
      fetchPayrollRecords();
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to create payroll.';
      toast.error(message);
    }
  };

  // Add a single employee's payroll record for the selected period
  const handleAddSinglePayroll = async () => {
    if (!addEmployeeId) {
      toast.error('Select an employee to add to payroll.');
      return;
    }
    setAddEmployeeBusy(true);
    try {
      await payrollService.createPayroll({
        employeeId: addEmployeeId,
        month: payrollMonth,
        year: payrollYear,
        applyAttendanceProration: true,
      });
      toast.success('Payroll record created for the selected employee.');
      setAddEmployeeId('');
      setBulkSkipped((prev) => prev.filter((s) => s.employeeId !== addEmployeeId));
      await fetchPayrollRecords();
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to add employee to payroll.';
      toast.error(message);
    } finally {
      setAddEmployeeBusy(false);
    }
  };

  const [bulkRecalcBusy, setBulkRecalcBusy] = useState(false);
  const handleBulkRecalcDrafts = async () => {
    const drafts = payrollRecords.filter((r) => r.status === 'DRAFT' && !r.lockedAt);
    if (drafts.length === 0) {
      toast('No unlocked DRAFT records to recalculate.');
      return;
    }
    setBulkRecalcBusy(true);
    let ok = 0;
    let fail = 0;
    try {
      for (const r of drafts) {
        try {
          await payrollService.recalculateDraftPayroll(r.id);
          ok += 1;
        } catch {
          fail += 1;
        }
      }
      if (ok > 0) toast.success(`Recalculated ${ok} draft record(s).`);
      if (fail > 0) toast.error(`${fail} draft record(s) failed to recalculate.`);
      fetchPayrollRecords();
    } finally {
      setBulkRecalcBusy(false);
    }
  };

  // Submit payroll for approval
  const handleSubmit = async (payrollId: string) => {
    setSubmittingId(payrollId);
    try {
      await payrollService.submitForApproval(payrollId);
      toast.success('Payroll submitted for approval.');
      fetchPayrollRecords();
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to submit.';
      toast.error(message);
    } finally {
      setSubmittingId(null);
    }
  };

  // Record-level lock / unlock / paid. These freeze the calculation so the
  // approved numbers can never drift; unlocking requires a recorded reason.
  const [recordLifecycleBusy, setRecordLifecycleBusy] = useState<string | null>(null);

  const handleLockRecord = async (record: PayrollRecordItem) => {
    if (!confirm(`Lock record ${record.id}? Locked payroll is immutable until an authorized unlock.`)) return;
    setRecordLifecycleBusy(record.id);
    try {
      await payrollService.lockPayroll(record.id);
      toast.success('Payroll record locked.');
      fetchPayrollRecords();
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to lock the record.';
      toast.error(message);
    } finally {
      setRecordLifecycleBusy(null);
    }
  };

  const handleUnlockRecord = async (record: PayrollRecordItem) => {
    const entered = window.prompt('Unlocking reopens this record. Enter the correction reason:');
    if (entered === null) return;
    if (!entered.trim()) { toast.error('A correction reason is required to unlock.'); return; }
    setRecordLifecycleBusy(record.id);
    try {
      await payrollService.unlockPayroll(record.id, entered.trim());
      toast.success('Payroll record unlocked.');
      fetchPayrollRecords();
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to unlock the record.';
      toast.error(message);
    } finally {
      setRecordLifecycleBusy(null);
    }
  };

  const handleMarkPaid = async (record: PayrollRecordItem) => {
    if (!confirm(`Mark record ${record.id} as paid? This records the disbursement moment.`)) return;
    setRecordLifecycleBusy(record.id);
    try {
      await payrollService.markPayrollPaid(record.id);
      toast.success('Payroll record marked as paid.');
      fetchPayrollRecords();
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to mark as paid.';
      toast.error(message);
    } finally {
      setRecordLifecycleBusy(null);
    }
  };

  // ---- Detail panel: click row → editable payout ----

  const [lwpOverrideInput, setLwpOverrideInput] = useState('');
  const [lwpOverrideBusy, setLwpOverrideBusy] = useState(false);

  const handleOpenDetail = async (record: PayrollRecordItem) => {
    setDetailRecord(record);
    setDetailComponents(record.components);
    setDetailDirty(false);
    setRemovedComponentIds([]);
    setAddHeaderCode('');
    setAddHeaderAmount('');
    setLwpOverrideInput(String(record.attendanceSummary?.lopDays ?? 0));
  };

  const handleApplyLwpOverride = async (targetLop?: number) => {
    if (!detailRecord) return;
    const val = targetLop !== undefined ? targetLop : Number(lwpOverrideInput);
    if (!Number.isFinite(val) || val < 0) {
      toast.error('Enter a valid non-negative LWP day count.');
      return;
    }
    setLwpOverrideBusy(true);
    try {
      const updated = await payrollService.recalculateDraftPayroll(detailRecord.id, val);
      setDetailRecord(updated);
      setDetailComponents(updated.components);
      setLwpOverrideInput(String(updated.attendanceSummary?.lopDays ?? val));
      setDetailDirty(false);
      toast.success(val === 0 ? 'All LWP days marked as Paid.' : `LWP updated to ${val} day(s).`);
      fetchPayrollRecords();
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message || 'Could not update LWP.';
      toast.error(msg);
    } finally {
      setLwpOverrideBusy(false);
    }
  };

  const handleDetailAmountChange = (index: number, raw: string) => {
    const next = [...detailComponents];
    next[index] = { ...next[index], amount: raw };
    setDetailComponents(next);
    setDetailDirty(true);
  };

  const handleAddDetailComponent = () => {
    if (!addHeaderCode) {
      toast.error('Select a salary header to add.');
      return;
    }
    const header = payheads.find((p) => p.code === addHeaderCode);
    if (!header) {
      toast.error('Selected header was not found.');
      return;
    }
    const amt = Number(addHeaderAmount);
    if (!Number.isFinite(amt) || amt < 0) {
      toast.error('Enter a valid non-negative amount.');
      return;
    }
    setDetailComponents((prev) => [
      ...prev,
      {
        id: '',
        name: header.name,
        type: header.type === 'DEDUCTION' ? 'DEDUCTION' : 'EARNING',
        amount: String(Math.round(amt * 100) / 100),
        sortOrder: 1000 + prev.length,
        salaryComponentId: null,
        payheadCode: header.code,
      },
    ]);
    setAddHeaderCode('');
    setAddHeaderAmount('');
    setDetailDirty(true);
  };

  const handleRemoveDetailComponent = (index: number) => {
    const target = detailComponents[index];
    if (target?.id) {
      setRemovedComponentIds((prev) => [...prev, target.id]);
    }
    setDetailComponents((prev) => prev.filter((_, i) => i !== index));
    setDetailDirty(true);
  };

  const handleDetailSave = async () => {
    if (!detailRecord || !detailDirty) return;
    const overrides = detailComponents
      .filter((c) => Boolean(c.id))
      .map((c) => ({ id: c.id, amount: Number(c.amount) || 0 }));
    const additions = detailComponents
      .filter((c) => !c.id)
      .map((c) => ({
        payheadCode: c.payheadCode || null,
        name: c.name,
        type: (c.type === 'DEDUCTION' ? 'DEDUCTION' : 'EARNING') as 'EARNING' | 'DEDUCTION',
        amount: Number(c.amount) || 0,
      }));
    setDetailSaving(true);
    try {
      const updated = await payrollService.updatePayrollComponents(detailRecord.id, {
        overrides,
        additions,
        removals: removedComponentIds,
      });
      setDetailRecord(updated);
      setDetailComponents(updated.components);
      setRemovedComponentIds([]);
      setDetailDirty(false);
      toast.success('Components updated.');
      fetchPayrollRecords();
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to save changes.';
      toast.error(message);
    } finally {
      setDetailSaving(false);
    }
  };

  const handleCloseDetail = () => {
    if (detailDirty && !confirm('Unsaved changes will be lost. Close anyway?')) return;
    setDetailRecord(null);
    setDetailComponents([]);
    setRemovedComponentIds([]);
    setDetailDirty(false);
  };

  // ---- Period-level lock with password confirmation ----

  const handleOpenLockDialog = () => {
    setLockPassword('');
    setLockError('');
    setLockDialogOpen(true);
  };

  const handleConfirmLockPeriod = async () => {
    if (!currentPeriod) return;
    setLockBusy(true);
    setLockError('');
    try {
      const result = await payrollService.lockPeriodWithPassword(currentPeriod.id, lockPassword);
      setPeriods((prev) => prev.map((p) => (p.id === result.period.id ? result.period : p)));
      toast.success(`Period locked. ${result.lockedRecords} record(s) frozen.`);
      setLockDialogOpen(false);
      setLockPassword('');
      fetchPayrollRecords();
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to lock the period.';
      setLockError(message);
      if ((err as { response?: { status?: number } }).response?.status === 401) {
        toast.error('Password confirmation failed.');
      } else {
        toast.error(message);
      }
    } finally {
      setLockBusy(false);
    }
  };

  // ---- HR Reopen (authorized unlock of locked period) ----

  const handleOpenReopenDialog = () => {
    setReopenReason('');
    setReopenDialogOpen(true);
  };

  const handleConfirmReopen = async () => {
    if (!currentPeriod || !reopenReason.trim()) return;
    setReopenBusy(true);
    try {
      const result = await payrollService.reopenLockedPeriod(currentPeriod.id, reopenReason.trim());
      setPeriods((prev) => prev.map((p) => (p.id === result.period.id ? result.period : p)));
      toast.success(`Period reopened. ${result.reopenedRecords} record(s) are editable again.`);
      setReopenDialogOpen(false);
      setReopenReason('');
      fetchPayrollRecords();
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to reopen the period.';
      toast.error(message);
    } finally {
      setReopenBusy(false);
    }
  };

  // ---- Bulk payslip generation ----

  const handleBulkGeneratePayslips = async () => {
    if (!currentPeriod) return;
    setPayslipGenBusy(true);
    setPayslipGenResult(null);
    try {
      const result = await payrollService.generateBulkPayslips(currentPeriod.id);
      const generated = result.length;
      const skipped = payrollRecords.filter((r) => r.status === 'APPROVED' && r.lockedAt).length - generated;
      setPayslipGenResult({ generated, skipped: Math.max(0, skipped) });
      toast.success(`${generated} payslip(s) generated and archived.`);
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to generate payslips.';
      toast.error(message);
    } finally {
      setPayslipGenBusy(false);
    }
  };

  // Add a component row. When a payhead from the catalog is picked, its
  // name/type come pre-filled so HR just enters the amount.
  const addComponentRow = (payhead?: SalaryPayhead) => {
    setStructureComponents([
      ...structureComponents,
      {
        id: `new-${Date.now()}`,
        name: payhead?.name || '',
        description: payhead?.description || null,
        type: payhead?.type || 'EARNING',
        calculationType: 'FIXED',
        amount: '',
        percentage: null,
        formula: null,
        sortOrder: structureComponents.length,
        isActive: true,
      },
    ]);
  };

  const updateComponent = (index: number, field: keyof SalaryComponentItem, value: string | boolean) => {
    const updated = [...structureComponents];
    updated[index] = { ...updated[index], [field]: value };
    setStructureComponents(updated);
  };

  const removeComponent = (index: number) => {
    setStructureComponents(structureComponents.filter((_, i) => i !== index));
  };

  const statusBadge = (status: string) => {
    const styles: Record<string, string> = {
      DRAFT: 'bg-slate-100 text-slate-700',
      PENDING_APPROVAL: 'bg-yellow-100 text-yellow-700',
      APPROVED: 'bg-emerald-100 text-emerald-700',
      REJECTED: 'bg-red-100 text-red-700',
    };
    return (
      <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${styles[status] || 'bg-slate-100 text-slate-700'}`}>
        {status.replace('_', ' ')}
      </span>
    );
  };

  const formatCurrency = (val: string | number) => {
    if (val === '' || val == null) return '—';
    const num = typeof val === 'number' ? val : parseFloat(val);
    if (Number.isNaN(num)) return String(val);
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(num);
  };

  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  // Structure form modal
  const renderStructureForm = () => {
    if (!showStructureForm || !selectedEmployee) return null;
    const isEditing = !!editingStructure;

    return (
      <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
        <div className="bg-white rounded-xl shadow-xl max-w-2xl w-full max-h-[90vh] overflow-y-auto">
          <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
            <h3 className="text-[15px] font-semibold text-slate-900">
              {isEditing ? 'Edit Salary Structure' : 'New Salary Structure'}
            </h3>
            <button
              onClick={() => {
                setShowStructureForm(false);
                setEditingStructure(null);
                setSelectedEmployee(null);
                setStructureComponents([]);
              }}
              className="text-slate-400 hover:text-slate-600"
            >
              <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
            </button>
          </div>
          <div className="p-6 space-y-4">
            <div className="bg-blue-50 border border-blue-200 rounded-lg p-3">
              <p className="text-[13px] text-blue-800">
                <span className="font-medium">Employee:</span>{' '}
                {selectedEmployee.firstName} {selectedEmployee.lastName} ({selectedEmployee.employeeCode})
              </p>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-[12px] font-medium text-slate-600 mb-1.5">Monthly CTC (INR)</label>
                <input
                  type="number"
                  value={structureFormData.monthlyCTC}
                  onChange={(e) => setStructureFormData({ ...structureFormData, monthlyCTC: e.target.value })}
                  placeholder="e.g. 50000"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500"
                  min="0"
                  step="0.01"
                />
              </div>
              <div>
                <label className="block text-[12px] font-medium text-slate-600 mb-1.5">Currency</label>
                <select
                  value={structureFormData.currency}
                  onChange={(e) => setStructureFormData({ ...structureFormData, currency: e.target.value })}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500"
                >
                  <option value="INR">INR</option>
                  <option value="USD">USD</option>
                  <option value="EUR">EUR</option>
                </select>
              </div>
              <div>
                <label className="block text-[12px] font-medium text-slate-600 mb-1.5">Effective From</label>
                <input
                  type="date"
                  value={structureFormData.effectiveFrom}
                  onChange={(e) => setStructureFormData({ ...structureFormData, effectiveFrom: e.target.value })}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500"
                />
              </div>
              <div>
                <label className="block text-[12px] font-medium text-slate-600 mb-1.5">Effective To (optional)</label>
                <input
                  type="date"
                  value={structureFormData.effectiveTo}
                  onChange={(e) => setStructureFormData({ ...structureFormData, effectiveTo: e.target.value })}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500"
                />
              </div>
            </div>

            {/* Salary Components */}
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="block text-[13px] font-medium text-slate-700">Salary Components</label>
                <button
                  onClick={() => addComponentRow()}
                  className="text-xs text-cyan-600 hover:text-cyan-700 font-medium"
                >
                  + Add Blank Component
                </button>
              </div>

              {/* Quick-pick from the configured salary headers */}
              {payheads.filter((h) => h.isActive).length > 0 && (
                <div className="mb-3">
                  <p className="text-[11px] font-medium uppercase tracking-wide text-slate-400 mb-1.5">Add a configured header</p>
                  <div className="flex flex-wrap gap-1.5">
                    {payheads.filter((h) => h.isActive).map((h) => (
                      <button
                        key={h.id}
                        type="button"
                        onClick={() => addComponentRow(h)}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-medium border transition ${
                          h.type === 'EARNING'
                            ? 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                            : 'border-red-200 bg-red-50 text-red-700 hover:bg-red-100'
                        }`}
                      >
                        + {h.name}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {structureComponents.length === 0 ? (
                <p className="text-[13px] text-slate-400 italic">No components added. The backend will create default components if none are provided.</p>
              ) : (
                <div className="space-y-2 max-h-60 overflow-y-auto">
                  {structureComponents.map((comp, idx) => (
                    <div key={comp.id} className="grid grid-cols-12 gap-2 items-center bg-slate-50 p-2 rounded-lg">
                      <div className="col-span-2">
                        <input
                          type="text"
                          value={comp.name}
                          onChange={(e) => updateComponent(idx, 'name', e.target.value)}
                          placeholder="Name"
                          className="w-full px-2 py-1 border border-slate-300 rounded text-xs focus:outline-none focus:ring-1 focus:ring-cyan-500"
                        />
                      </div>
                      <div className="col-span-2">
                        <select
                          value={comp.type}
                          onChange={(e) => updateComponent(idx, 'type', e.target.value)}
                          className="w-full px-2 py-1 border border-slate-300 rounded text-xs focus:outline-none"
                        >
                          <option value="EARNING">Earning</option>
                          <option value="DEDUCTION">Deduction</option>
                        </select>
                      </div>
                      <div className="col-span-2">
                        <select
                          value={comp.calculationType || 'FIXED'}
                          onChange={(e) => updateComponent(idx, 'calculationType', e.target.value)}
                          className="w-full px-2 py-1 border border-slate-300 rounded text-xs focus:outline-none"
                          title="Calculation method"
                        >
                          <option value="FIXED">Fixed amount</option>
                          <option value="PERCENTAGE_OF_CTC">% of CTC</option>
                          <option value="PERCENTAGE_OF_BASIC">% of Basic</option>
                          <option value="FORMULA">Formula</option>
                          <option value="BALANCE">Balance amount</option>
                        </select>
                      </div>
                      <div className="col-span-2">
                        {comp.calculationType === 'FORMULA' ? (
                          <input type="text" value={comp.formula || ''} onChange={(e) => updateComponent(idx, 'formula', e.target.value)} placeholder="BASIC * 50%" className="w-full px-2 py-1 border border-slate-300 rounded text-xs focus:outline-none focus:ring-1 focus:ring-cyan-500" />
                        ) : comp.calculationType === 'PERCENTAGE_OF_CTC' || comp.calculationType === 'PERCENTAGE_OF_BASIC' ? (
                          <input type="number" value={comp.percentage ?? ''} onChange={(e) => updateComponent(idx, 'percentage', e.target.value)} placeholder="Percent" className="w-full px-2 py-1 border border-slate-300 rounded text-xs focus:outline-none focus:ring-1 focus:ring-cyan-500" min="0" step="0.01" />
                        ) : comp.calculationType === 'BALANCE' ? (
                          <span className="block text-xs text-slate-500 py-1">Remainder</span>
                        ) : (
                        <input
                          type="number"
                          value={comp.amount}
                          onChange={(e) => updateComponent(idx, 'amount', e.target.value)}
                          placeholder="Amount"
                          className="w-full px-2 py-1 border border-slate-300 rounded text-xs focus:outline-none focus:ring-1 focus:ring-cyan-500"
                          min="0"
                          step="0.01"
                        />
                        )}
                      </div>
                      <div className="col-span-2">
                        <input
                          type="text"
                          value={comp.description || ''}
                          onChange={(e) => updateComponent(idx, 'description', e.target.value)}
                          placeholder="Description"
                          className="w-full px-2 py-1 border border-slate-300 rounded text-xs focus:outline-none focus:ring-1 focus:ring-cyan-500"
                        />
                      </div>
                      <div className="col-span-2 text-right">
                        <button
                          onClick={() => removeComponent(idx)}
                          className="text-red-500 hover:text-red-700 text-xs"
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
          <div className="px-6 py-4 border-t border-slate-200 flex items-center justify-end gap-3">
            <button
              onClick={() => {
                setShowStructureForm(false);
                setEditingStructure(null);
                setSelectedEmployee(null);
              }}
              className="px-4 py-2 text-[13px] text-slate-600 hover:text-slate-800"
            >
              Cancel
            </button>
            <button
              onClick={handleSaveStructure}
              disabled={structureSaving}
              className="px-4 py-2 bg-cyan-600 text-white text-[13px] rounded-lg hover:bg-cyan-700 disabled:opacity-50"
            >
              {structureSaving ? 'Saving...' : isEditing ? 'Update' : 'Create Structure'}
            </button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <DashboardShell
      role="HR_ADMIN"
      userName={(user?.profile?.firstName && user?.profile?.lastName)
        ? `${user.profile.firstName} ${user.profile.lastName}`
        : user?.email || 'HR_ADMIN'}
      userEmail={user?.email || ''}
      onLogout={logout}
    >
      <Header title="Payroll Management" subtitle="Salary structures and payroll preparation" />
      <div className="p-6">
        {/* Tabs */}
        <div className="flex items-center gap-1 mb-6">
          {[
            { key: 'salary-structures', label: 'Salary Structures' },
            { key: 'salary-headers', label: 'Salary Headers' },
            { key: 'prepare-payroll', label: 'Payroll Preparation' },
            { key: 'period-lifecycle', label: 'Period & Lifecycle' },
          ].map((tab) => (
            <button
              key={tab.key}
              onClick={() => setActiveTab(tab.key as Tab)}
              className={`px-4 py-2 text-[13px] font-medium rounded-lg transition-colors ${
                activeTab === tab.key
                  ? 'bg-cyan-100 text-cyan-700'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {activeTab === 'salary-structures' && (
          <div className="space-y-6">
            {/* Employee Search */}
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              <h3 className="text-[13px] font-medium text-slate-700 mb-3">Select Employee</h3>
              <div className="flex items-center gap-3">
                <input
                  type="text"
                  value={employeeSearch}
                  onChange={(e) => setEmployeeSearch(e.target.value)}
                  placeholder="Search by name or employee code..."
                  className="flex-1 px-3 py-2 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500"
                />
                {selectedEmployee && (
                  <div className="text-[13px] text-slate-600">
                    Selected: <span className="font-medium">{selectedEmployee.firstName} {selectedEmployee.lastName}</span>
                    <button
                      onClick={() => {
                        setSelectedEmployee(null);
                        setSelectedStructure(null);
                        setEmployeeSearch('');
                      }}
                      className="ml-2 text-red-500 text-xs hover:underline"
                    >
                      Clear
                    </button>
                  </div>
                )}
              </div>
              {employeeResults.length > 0 && (
                <div className="mt-2 border border-slate-200 rounded-lg overflow-hidden">
                  {employeeResults.map((emp) => (
                    <button
                      key={emp.id}
                      onClick={() => {
                        setSelectedEmployee(emp);
                        setEmployeeSearch('');
                        setEmployeeResults([]);
                      }}
                      className="w-full text-left px-4 py-2 text-[13px] hover:bg-slate-50 border-b border-slate-100 last:border-0"
                    >
                      <span className="font-medium">{emp.firstName} {emp.lastName}</span>
                      <span className="text-slate-400 ml-2">{emp.employeeCode}</span>
                      <span className="text-slate-400 ml-2 text-xs">({emp.email})</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Selected Structure */}
            {selectedEmployee && (
              <div className="bg-white rounded-xl border border-slate-200">
                <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
                  <h3 className="text-[15px] font-semibold text-slate-900">Salary Structure</h3>
                  <button
                    onClick={() => {
                      setEditingStructure(selectedStructure);
                      setStructureFormData({
                        monthlyCTC: selectedStructure?.monthlyCTC || '',
                        currency: selectedStructure?.currency || 'INR',
                        effectiveFrom: selectedStructure?.effectiveFrom || '',
                        effectiveTo: selectedStructure?.effectiveTo || '',
                      });
                      setStructureComponents(selectedStructure?.components || []);
                      setShowStructureForm(true);
                    }}
                    className="px-3 py-1.5 bg-cyan-600 text-white text-[13px] rounded-lg hover:bg-cyan-700"
                  >
                    {selectedStructure ? 'Edit Structure' : 'Create Structure'}
                  </button>
                </div>
                {structureLoading ? (
                  <div className="p-8 text-center text-slate-500">Loading...</div>
                ) : selectedStructure ? (
                  <div className="p-6">
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
                      <div>
                        <p className="text-[12px] font-medium text-slate-500">Monthly CTC</p>
                        <p className="text-base font-bold text-slate-900">{formatCurrency(selectedStructure.monthlyCTC)}</p>
                      </div>
                      <div>
                        <p className="text-[12px] font-medium text-slate-500">Currency</p>
                        <p className="text-[13px] text-slate-900">{selectedStructure.currency}</p>
                      </div>
                      <div>
                        <p className="text-[12px] font-medium text-slate-500">Status</p>
                        <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                          selectedStructure.isActive ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'
                        }`}>
                          {selectedStructure.isActive ? 'Active' : 'Inactive'}
                        </span>
                      </div>
                      <div>
                        <p className="text-[12px] font-medium text-slate-500">Effective From</p>
                        <p className="text-[13px] text-slate-900">{selectedStructure.effectiveFrom}</p>
                      </div>
                    </div>
                    {selectedStructure.effectiveTo && (
                      <div className="mb-4">
                        <p className="text-[12px] font-medium text-slate-500">Effective To</p>
                        <p className="text-[13px] text-slate-900">{selectedStructure.effectiveTo}</p>
                      </div>
                    )}
                    {selectedStructure.components.length > 0 && (
                      <div>
                        <h4 className="text-[13px] font-medium text-slate-700 mb-2">Components</h4>
                        <div className="overflow-x-auto">
                          <table className="w-full">
                            <thead className="bg-slate-50">
                              <tr>
                                <th className="px-4 py-2 text-left text-[12px] font-medium text-slate-500 uppercase">Name</th>
                                <th className="px-4 py-2 text-left text-[12px] font-medium text-slate-500 uppercase">Type</th>
                                <th className="px-4 py-2 text-left text-[12px] font-medium text-slate-500 uppercase">Calculation</th>
                                <th className="px-4 py-2 text-right text-[12px] font-medium text-slate-500 uppercase">Amount</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-200">
                              {selectedStructure.components.map((comp) => (
                                <tr key={comp.id}>
                                  <td className="px-4 py-3 text-[13px] text-slate-900">
                                    {comp.name}
                                    {comp.description && <p className="text-xs text-slate-400">{comp.description}</p>}
                                  </td>
                                  <td className="px-4 py-3">
                                    <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                                      comp.type === 'EARNING' ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'
                                    }`}>
                                      {comp.type}
                                    </span>
                                  </td>
                                  <td className="px-4 py-3 text-[13px] text-slate-600">{comp.calculationType}</td>
                                  <td className="px-4 py-3 text-[13px] text-slate-900 text-right">{formatCurrency(comp.amount)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="p-6">
                    <p className="text-[13px] text-slate-500 mb-2">No salary structure found for this employee.</p>
                    <button
                      onClick={() => {
                        setEditingStructure(null);
                        setStructureFormData({ monthlyCTC: '', currency: 'INR', effectiveFrom: '', effectiveTo: '' });
                        setStructureComponents([]);
                        setShowStructureForm(true);
                      }}
                      className="px-3 py-1.5 bg-cyan-600 text-white text-[13px] rounded-lg hover:bg-cyan-700"
                    >
                      Create Structure
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* All Structures List */}
            <div className="bg-white rounded-xl border border-slate-200">
              <div className="px-6 py-4 border-b border-slate-200">
                <h3 className="text-[15px] font-semibold text-slate-900">All Salary Structures</h3>
              </div>
              {structureLoading ? (
                <div className="p-8 text-center text-slate-500">Loading...</div>
              ) : structures.length === 0 ? (
                <div className="p-8 text-center text-slate-500">No salary structures found.</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead className="bg-slate-50">
                      <tr>
                        <th className="px-6 py-3 text-left text-[12px] font-medium text-slate-500 uppercase">Employee</th>
                        <th className="px-6 py-3 text-left text-[12px] font-medium text-slate-500 uppercase">CTC</th>
                        <th className="px-6 py-3 text-left text-[12px] font-medium text-slate-500 uppercase">Status</th>
                        <th className="px-6 py-3 text-left text-[12px] font-medium text-slate-500 uppercase">Effective From</th>
                        <th className="px-6 py-3 text-left text-[12px] font-medium text-slate-500 uppercase">Effective To</th>
                        <th className="px-6 py-3 text-right text-[12px] font-medium text-slate-500 uppercase">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {structures.map((s) => (
                        <tr key={s.id} className="hover:bg-slate-50">
                          <td className="px-6 py-4 text-[13px] text-slate-900">
                            Employee: {s.employeeName ? `${s.employeeName}${s.employeeCode ? ` (${s.employeeCode})` : ''}` : s.employeeId}
                          </td>
                          <td className="px-6 py-4 text-[13px] text-slate-600">{formatCurrency(s.monthlyCTC)}</td>
                          <td className="px-6 py-4">
                            <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                              s.isActive ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'
                            }`}>
                              {s.isActive ? 'Active' : 'Inactive'}
                            </span>
                          </td>
                          <td className="px-6 py-4 text-[13px] text-slate-600">{s.effectiveFrom}</td>
                          <td className="px-6 py-4 text-[13px] text-slate-600">{s.effectiveTo || '—'}</td>
                          <td className="px-6 py-4 text-right">
                            <button
                              onClick={() => {
                                // employeeId is now an employees.id (picker key);
                                // carry the display fields so the form header reads
                                // correctly without a second fetch.
                                const [first, ...rest] = String(s.employeeName || '').split(' ');
                                setSelectedEmployee({
                                  id: s.employeeId,
                                  firstName: first || s.employeeId,
                                  lastName: rest.join(' '),
                                  employeeCode: s.employeeCode || '',
                                } as Employee);
                                setSelectedStructure(s);
                              }}
                              className="text-[13px] text-cyan-600 hover:text-cyan-700 font-medium"
                            >
                              View
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {renderStructureForm()}
          </div>
        )}

        {activeTab === 'salary-headers' && (
          <div className="space-y-6">
            <div className="bg-white rounded-xl border border-slate-200">
              <div className="px-6 py-4 border-b border-slate-200">
                <h3 className="text-[15px] font-semibold text-slate-900">Configure Salary Headers</h3>
                <p className="mt-1 text-[12px] text-slate-500">
                  These headers (payheads) are offered when building an employee's salary structure. Add the ones
                  your organisation uses, then pick which are active.
                </p>
              </div>

              {/* Add new payhead */}
              <div className="p-6">
                <div className="grid grid-cols-2 md:grid-cols-5 gap-3 items-end">
                  <div>
                    <label className="block text-[12px] font-medium text-slate-600 mb-1.5">Code</label>
                    <input
                      type="text"
                      value={payheadForm.code}
                      onChange={(e) => setPayheadForm({ ...payheadForm, code: e.target.value })}
                      placeholder="e.g. LTA"
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500"
                    />
                  </div>
                  <div className="md:col-span-2">
                    <label className="block text-[12px] font-medium text-slate-600 mb-1.5">Name</label>
                    <input
                      type="text"
                      value={payheadForm.name}
                      onChange={(e) => setPayheadForm({ ...payheadForm, name: e.target.value })}
                      placeholder="e.g. Leave Travel Allowance"
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[12px] font-medium text-slate-600 mb-1.5">Type</label>
                    <select
                      value={payheadForm.type}
                      onChange={(e) => setPayheadForm({ ...payheadForm, type: e.target.value as 'EARNING' | 'DEDUCTION' })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500"
                    >
                      <option value="EARNING">Earning</option>
                      <option value="DEDUCTION">Deduction</option>
                    </select>
                  </div>
                  <button
                    onClick={handleCreatePayhead}
                    disabled={payheadSaving}
                    className="px-4 py-2 bg-cyan-600 text-white text-[13px] rounded-lg hover:bg-cyan-700 disabled:opacity-50"
                  >
                    {payheadSaving ? 'Adding…' : 'Add Header'}
                  </button>
                </div>
              </div>
            </div>

            {/* Payhead list */}
            <div className="bg-white rounded-xl border border-slate-200">
              <div className="px-6 py-4 border-b border-slate-200">
                <h3 className="text-[15px] font-semibold text-slate-900">Salary Headers</h3>
              </div>
              {payheadsLoading ? (
                <div className="p-8 text-center text-slate-500">Loading...</div>
              ) : payheads.length === 0 ? (
                <div className="p-8 text-center text-slate-500">No salary headers configured yet. Add one above.</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead className="bg-slate-50">
                      <tr>
                        <th className="px-6 py-3 text-left text-[12px] font-medium text-slate-500 uppercase">Code</th>
                        <th className="px-6 py-3 text-left text-[12px] font-medium text-slate-500 uppercase">Name</th>
                        <th className="px-6 py-3 text-left text-[12px] font-medium text-slate-500 uppercase">Type</th>
                        <th className="px-6 py-3 text-left text-[12px] font-medium text-slate-500 uppercase">Status</th>
                        <th className="px-6 py-3 text-right text-[12px] font-medium text-slate-500 uppercase">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {payheads.map((h) => (
                        <tr key={h.id} className={`hover:bg-slate-50 ${!h.isActive ? 'opacity-60' : ''}`}>
                          <td className="px-6 py-4 text-[13px] font-mono text-slate-700">{h.code}</td>
                          <td className="px-6 py-4 text-[13px] text-slate-900">
                            {h.name}
                            {h.description && <p className="text-xs text-slate-400">{h.description}</p>}
                          </td>
                          <td className="px-6 py-4">
                            <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                              h.type === 'EARNING' ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'
                            }`}>
                              {h.type}
                            </span>
                          </td>
                          <td className="px-6 py-4">
                            <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                              h.isActive ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-600'
                            }`}>
                              {h.isActive ? 'Active' : 'Inactive'}
                            </span>
                          </td>
                          <td className="px-6 py-4 text-right">
                            <div className="flex items-center gap-2 justify-end">
                              <button
                                onClick={() => handleTogglePayhead(h)}
                                className="text-xs text-cyan-600 hover:text-cyan-700 font-medium"
                              >
                                {h.isActive ? 'Deactivate' : 'Activate'}
                              </button>
                              <button
                                onClick={() => handleDeletePayhead(h)}
                                className="text-xs text-red-500 hover:text-red-700 font-medium"
                              >
                                Remove
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

        {activeTab === 'period-lifecycle' && (
          <div className="space-y-6">
            {/* Period card: status, review gates, transitions */}
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              <div className="flex items-center justify-between mb-1">
                <h3 className="text-[13px] font-medium text-slate-700">Payroll Period — {monthNames[payrollMonth - 1]} {payrollYear}</h3>
                {currentPeriod && (
                  <span className="text-[12px] font-semibold px-2.5 py-1 rounded-full bg-cyan-50 text-cyan-700">{currentPeriod.status.replace(/_/g, ' ')}</span>
                )}
              </div>
              <p className="mb-3 text-[12px] text-slate-500">
                Optional monthly checklist to track HR &amp; Finance sign-off for this pay period before locking.
              </p>
              {periodsLoading ? (
                <div className="py-6 text-center text-[13px] text-slate-500">Loading period…</div>
              ) : currentPeriod ? (
                <div className="space-y-4">
                  {/* Review gate summary */}
                  <div className="grid grid-cols-2 gap-3">
                    <div className="rounded-lg border border-slate-200 p-3">
                      <p className="text-[12px] font-medium text-slate-600">HR Review</p>
                      <p className="text-[13px] text-slate-900">{currentPeriod.hrReviewedAt ? 'Recorded' : 'Pending'}</p>
                    </div>
                    <div className="rounded-lg border border-slate-200 p-3">
                      <p className="text-[12px] font-medium text-slate-600">Finance Review</p>
                      <p className="text-[13px] text-slate-900">{currentPeriod.financeReviewedAt ? 'Recorded' : 'Pending'}</p>
                    </div>
                  </div>
                  {/* Available transitions, computed from the period state machine */}
                  <div className="flex flex-wrap items-center gap-2">
                    {PERIOD_FLOW
                      .filter((step) => step.from === currentPeriod.status)
                      .map((step) => (
                        <button
                          key={`${step.from}-${step.to}`}
                          onClick={() => handlePeriodTransition(currentPeriod, step.to, Boolean(step.unlock))}
                          disabled={periodBusy === currentPeriod.id}
                          className={`text-[12px] px-3 py-1.5 rounded-lg disabled:opacity-50 ${
                            step.unlock
                              ? 'border border-amber-400 text-amber-700 hover:bg-amber-50'
                              : 'bg-cyan-600 text-white hover:bg-cyan-700'
                          }`}
                        >
                          {step.label}
                        </button>
                      ))}
                    <button
                      onClick={() => handleRecordReview(currentPeriod, 'HR_REVIEW')}
                      disabled={periodBusy === currentPeriod.id || !!currentPeriod.hrReviewedAt}
                      className="text-[12px] px-3 py-1.5 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      Record HR Review
                    </button>
                    <button
                      onClick={() => handleRecordReview(currentPeriod, 'FINANCE_REVIEW')}
                      disabled={periodBusy === currentPeriod.id || !!currentPeriod.financeReviewedAt}
                      className="text-[12px] px-3 py-1.5 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      Record Finance Review
                    </button>
                  </div>
                  {/* Unlock trail */}
                  {currentPeriod.unlockedAt && (
                    <p className="text-[12px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                      Last authorized unlock: {new Date(currentPeriod.unlockedAt).toLocaleString()} — {currentPeriod.unlockReason || 'no reason recorded'}
                    </p>
                  )}
                  {currentPeriod.lockedAt && !currentPeriod.unlockedAt && (
                    <p className="text-[12px] text-slate-500">Locked: {new Date(currentPeriod.lockedAt).toLocaleString()}</p>
                  )}
                  {currentPeriod.paidAt && (
                    <p className="text-[12px] text-emerald-700 bg-emerald-50 rounded-lg px-3 py-2">Period paid: {new Date(currentPeriod.paidAt).toLocaleString()}</p>
                  )}
                </div>
              ) : (
                <div className="py-6 text-center text-[13px] text-slate-500">
                  No period yet for this month —{' '}
                  <button onClick={() => fetchPeriods(payrollMonth, payrollYear)} className="text-cyan-600 hover:underline">create it</button>.
                </div>
              )}
            </div>

            {/* One-time adjustments */}
            <div className="bg-white rounded-xl border border-slate-200">
              <div className="px-6 py-4 border-b border-slate-200">
                <h3 className="text-[15px] font-semibold text-slate-900">One-time Adjustments (pending)</h3>
                <p className="mt-1 text-[12px] text-slate-500">
                  Bonuses, incentives, arrears and advances are consumed by the next payroll run for the employee and linked back to the record that applied them.
                </p>
              </div>
              <div className="p-4 grid grid-cols-1 md:grid-cols-5 gap-3 items-end">
                <Field label="Employee">
                  <select
                    value={adjustmentForm.employeeId}
                    onChange={(e) => setAdjustmentForm((f) => ({ ...f, employeeId: e.target.value }))}
                    className={inputCls}
                  >
                    <option value="">Select employee...</option>
                    {allEmployees.map((emp) => (
                      <option key={emp.id} value={emp.id}>
                        {emp.firstName} {emp.lastName} ({emp.employeeCode})
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Type">
                  <select value={adjustmentForm.type} onChange={(e) => setAdjustmentForm((f) => ({ ...f, type: e.target.value as OneTimeAdjustment['type'] }))} className={inputCls}>
                    <option value="BONUS">Bonus</option>
                    <option value="INCENTIVE">Incentive</option>
                    <option value="ONE_TIME_EARNING">One-time Earning</option>
                    <option value="ARREARS">Arrears</option>
                    <option value="SALARY_ADVANCE">Salary Advance</option>
                    <option value="ONE_TIME_DEDUCTION">One-time Deduction</option>
                  </select>
                </Field>
                <Field label="Amount"><input type="number" value={adjustmentForm.amount} onChange={(e) => setAdjustmentForm((f) => ({ ...f, amount: e.target.value }))} className={inputCls} /></Field>
                <Field label="Reason (optional)"><input value={adjustmentForm.reason} onChange={(e) => setAdjustmentForm((f) => ({ ...f, reason: e.target.value }))} className={inputCls} /></Field>
                <button onClick={handleCreateAdjustment} disabled={adjustmentSaving} className="px-4 py-2 bg-cyan-600 text-white text-[13px] rounded-lg hover:bg-cyan-700 disabled:opacity-50">
                  {adjustmentSaving ? 'Queuing…' : 'Queue Adjustment'}
                </button>
              </div>
              {adjustmentsLoading ? (
                <div className="p-6 text-center text-[13px] text-slate-500">Loading…</div>
              ) : adjustments.length === 0 ? (
                <div className="px-6 pb-4 text-[12px] text-slate-500">No pending one-time adjustments.</div>
              ) : (
                <table className="w-full">
                  <thead className="bg-slate-50">
                    <tr>
                      <th className="px-6 py-3 text-left text-[12px] font-medium text-slate-500 uppercase">Employee</th>
                      <th className="px-6 py-3 text-left text-[12px] font-medium text-slate-500 uppercase">Type</th>
                      <th className="px-6 py-3 text-right text-[12px] font-medium text-slate-500 uppercase">Amount</th>
                      <th className="px-6 py-3 text-left text-[12px] font-medium text-slate-500 uppercase">Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {adjustments.map((adj) => (
                      <tr key={adj.id}>
                        <td className="px-6 py-3 text-[13px] font-mono text-slate-700">{adj.employeeId}</td>
                        <td className="px-6 py-3 text-[13px] text-slate-700">{adj.type.replace(/_/g, ' ')}</td>
                        <td className="px-6 py-3 text-[13px] text-slate-700 text-right">{formatCurrency(adj.amount)}</td>
                        <td className="px-6 py-3 text-[12px] text-slate-500">{adj.reason || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        )}

        {activeTab === 'prepare-payroll' && (
          <div className="space-y-6">
            {/* Period Selection + Period-level actions */}
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              <div className="flex items-center gap-4 flex-wrap">
                <div>
                  <label className="block text-[12px] font-medium text-slate-500 mb-1">Month</label>
                  <select
                    value={payrollMonth}
                    onChange={(e) => setPayrollMonth(parseInt(e.target.value))}
                    className="px-3 py-2 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500"
                  >
                    {monthNames.map((m, i) => (
                      <option key={m} value={i + 1}>{m}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[12px] font-medium text-slate-500 mb-1">Year</label>
                  <input
                    type="number"
                    value={payrollYear}
                    onChange={(e) => setPayrollYear(parseInt(e.target.value) || 2025)}
                    className="w-24 px-3 py-2 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500"
                    min="2000"
                    max="2100"
                  />
                </div>
                <div>
                  <label className="block text-[12px] font-medium text-slate-500 mb-1">Status</label>
                  <select
                    value={payrollStatusFilter}
                    onChange={(e) => setPayrollStatusFilter(e.target.value)}
                    className="px-3 py-2 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500"
                  >
                    <option value="">All</option>
                    {PAYROLL_STATUSES.map((s) => (
                      <option key={s} value={s}>{s.replace('_', ' ')}</option>
                    ))}
                  </select>
                </div>
                <div className="flex items-end gap-2 flex-wrap">
                  <button
                    onClick={handleBulkCreate}
                    className="px-4 py-2 bg-cyan-600 text-white text-[13px] rounded-lg hover:bg-cyan-700"
                  >
                    Create All Active
                  </button>
                  {(() => {
                    const existingCodes = new Set(payrollRecords.map((r) => r.employeeCode).filter(Boolean));
                    const existingIds = new Set(payrollRecords.map((r) => String(r.employeeId)));
                    const missingFromRun = structures.filter((s) => {
                      if (s.employeeCode && existingCodes.has(s.employeeCode)) return false;
                      if (existingIds.has(String(s.employeeId))) return false;
                      return true;
                    });
                    if (missingFromRun.length === 0) return null;
                    return (
                      <div className="flex items-center gap-1.5">
                        <select
                          value={addEmployeeId}
                          onChange={(e) => setAddEmployeeId(e.target.value)}
                          className="px-3 py-2 border border-slate-300 rounded-lg text-[13px] bg-white focus:outline-none focus:ring-2 focus:ring-cyan-500 max-w-[240px]"
                        >
                          <option value="">Add missing employee ({missingFromRun.length})…</option>
                          {missingFromRun.map((s) => (
                            <option key={s.id} value={s.employeeId}>
                              {s.employeeName || `Employee #${s.employeeId}`}{s.employeeCode ? ` (${s.employeeCode})` : ''}
                            </option>
                          ))}
                        </select>
                        <button
                          onClick={handleAddSinglePayroll}
                          disabled={!addEmployeeId || addEmployeeBusy}
                          className="px-3 py-2 bg-slate-800 text-white text-[13px] rounded-lg hover:bg-slate-900 disabled:opacity-50"
                        >
                          {addEmployeeBusy ? 'Adding…' : 'Add'}
                        </button>
                      </div>
                    );
                  })()}
                  {payrollRecords.some((r) => r.status === 'DRAFT' && !r.lockedAt) && (
                    <button
                      onClick={handleBulkRecalcDrafts}
                      disabled={bulkRecalcBusy}
                      className="px-4 py-2 border border-slate-300 bg-white text-slate-700 text-[13px] rounded-lg hover:bg-slate-50 disabled:opacity-50"
                      title="Recalculate all unlocked DRAFT records using the latest attendance and salary rules"
                    >
                      {bulkRecalcBusy ? 'Recalculating…' : 'Recalc All Drafts'}
                    </button>
                  )}
                  {/* Period-level lock — only enabled when the period is APPROVED */}
                  {currentPeriod && currentPeriod.status === 'APPROVED' && !currentPeriod.lockedAt && (
                    <button
                      onClick={handleOpenLockDialog}
                      disabled={periodsLoading}
                      className="px-4 py-2 bg-amber-600 text-white text-[13px] rounded-lg hover:bg-amber-700 disabled:opacity-50"
                      title="Lock the entire period (requires password confirmation)"
                    >
                      Lock Period
                    </button>
                  )}
                  {/* Generate payslips from locked/paid period */}
                  {currentPeriod && (currentPeriod.status === 'LOCKED' || currentPeriod.status === 'PAID') && (
                    <button
                      onClick={handleBulkGeneratePayslips}
                      disabled={payslipGenBusy}
                      className="px-4 py-2 bg-emerald-600 text-white text-[13px] rounded-lg hover:bg-emerald-700 disabled:opacity-50"
                    >
                      {payslipGenBusy ? 'Generating…' : 'Generate Payslips'}
                    </button>
                  )}
                  {/* HR reopen — only on a LOCKED period */}
                  {currentPeriod && currentPeriod.status === 'LOCKED' && (
                    <button
                      onClick={handleOpenReopenDialog}
                      disabled={periodsLoading}
                      className="px-4 py-2 border border-amber-400 text-amber-700 text-[13px] rounded-lg hover:bg-amber-50 disabled:opacity-50"
                    >
                      HR Reopen
                    </button>
                  )}
                </div>
              </div>
              {/* Payslip generation result */}
              {payslipGenResult && (
                <div className="mt-3 text-[12px] text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
                  {payslipGenResult.generated} payslip(s) generated and archived.
                  {payslipGenResult.skipped > 0 && ` ${payslipGenResult.skipped} already existed (skipped).`}
                </div>
              )}
              {/* Skipped employees breakdown from Create All Active */}
              {bulkSkipped.length > 0 && (
                <div className="mt-3 text-[12px] text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-3.5 py-2.5">
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <span className="font-semibold">Skipped during bulk create ({bulkSkipped.length}):</span>
                    <button
                      type="button"
                      onClick={() => setBulkSkipped([])}
                      className="text-amber-700 hover:text-amber-900 text-[11px] underline"
                    >
                      Dismiss
                    </button>
                  </div>
                  <ul className="list-disc pl-4 space-y-0.5">
                    {bulkSkipped.map((item) => (
                      <li key={item.employeeId}>
                        <span className="font-medium">{item.label}:</span> {item.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            {/* Payroll Records — full width table; Payout Detail opens in a dedicated modal frame */}
            <div className="bg-white rounded-xl border border-slate-200">
              <div>
                <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
                  <h3 className="text-[15px] font-semibold text-slate-900">Payroll Records — {monthNames[payrollMonth - 1]} {payrollYear}</h3>
                  <input
                    type="text"
                    value={payrollFilter}
                    onChange={(e) => setPayrollFilter(e.target.value)}
                    placeholder="Filter records..."
                    className="px-3 py-1.5 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500"
                  />
                </div>
                {payrollLoading ? (
                  <div className="p-8 text-center text-slate-500">Loading...</div>
                ) : payrollRecords.length === 0 ? (
                  <div className="p-8 text-center text-slate-500">No payroll records for this period. Click "Create All Active" to generate them.</div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full">
                      <thead className="bg-slate-50">
                        <tr>
                          <th className="px-3 py-3 text-left text-[11px] font-medium text-slate-500 uppercase">Employee</th>
                          <th className="px-3 py-3 text-left text-[11px] font-medium text-slate-500 uppercase">Status</th>
                          <th className="px-3 py-3 text-right text-[11px] font-medium text-slate-500 uppercase">Work Days</th>
                          <th className="px-3 py-3 text-right text-[11px] font-medium text-slate-500 uppercase">LWP</th>
                          <th className="px-3 py-3 text-right text-[11px] font-medium text-slate-500 uppercase">Earnings</th>
                          <th className="px-3 py-3 text-right text-[11px] font-medium text-slate-500 uppercase">Deductions</th>
                          <th className="px-3 py-3 text-right text-[11px] font-medium text-slate-500 uppercase">Net Pay</th>
                          <th className="px-3 py-3 text-right text-[11px] font-medium text-slate-500 uppercase">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200">
                        {payrollRecords.map((record) => {
                          const earnings = record.components.filter((c) => c.type === 'EARNING').reduce((s, c) => s + Number(c.amount), 0);
                          const deductions = record.components.filter((c) => c.type === 'DEDUCTION').reduce((s, c) => s + Number(c.amount), 0);
                          const isSelected = detailRecord?.id === record.id;
                          return (
                            <tr
                              key={record.id}
                              className={`cursor-pointer ${isSelected ? 'bg-cyan-50' : 'hover:bg-slate-50'}`}
                              onClick={() => handleOpenDetail(record)}
                            >
                              <td className="px-3 py-3 text-[13px] text-slate-900">
                                <div className="font-medium">
                                  {record.employeeName || `Employee #${record.employeeId}`}
                                </div>
                                {record.employeeCode && (
                                  <div className="font-mono text-[11px] text-slate-400">{record.employeeCode}</div>
                                )}
                              </td>
                              <td className="px-3 py-3">
                                <div className="flex flex-col gap-1">
                                  {statusBadge(record.status)}
                                  {record.lockedAt && (
                                    <span className="text-[10px] text-amber-700 bg-amber-50 px-1.5 py-0.5 rounded">Locked</span>
                                  )}
                                  {record.paidAt && (
                                    <span className="text-[10px] text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded">Paid</span>
                                  )}
                                  {record.rejectionReason && (
                                    <span className="text-xs text-red-600 bg-red-50 px-2 py-0.5 rounded truncate max-w-[180px]" title={record.rejectionReason}>
                                      Rejected: {record.rejectionReason}
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="px-3 py-3 text-[13px] text-slate-700 text-right tabular-nums">
                                {record.attendanceSummary ? (
                                  <span title={`Present: ${record.attendanceSummary.presentDays}, Paid Leave: ${record.attendanceSummary.paidLeaveDays}`}>
                                    {record.attendanceSummary.presentDays + record.attendanceSummary.paidLeaveDays}/{record.attendanceSummary.workingDays}
                                  </span>
                                ) : '—'}
                              </td>
                              <td className="px-3 py-3 text-[13px] text-right tabular-nums">
                                {record.attendanceSummary ? (
                                  <span className={record.attendanceSummary.lopDays > 0 ? 'font-semibold text-red-600' : 'text-slate-500'}>
                                    {record.attendanceSummary.lopDays}
                                  </span>
                                ) : '—'}
                              </td>
                              <td className="px-3 py-3 text-[13px] text-emerald-700 text-right font-medium">{formatCurrency(earnings)}</td>
                              <td className="px-3 py-3 text-[13px] text-red-700 text-right font-medium">{formatCurrency(deductions)}</td>
                              <td className="px-3 py-3 text-[13px] font-semibold text-slate-900 text-right">{formatCurrency(Number(record.netPay))}</td>
                              <td className="px-3 py-3 text-right">
                                <div className="flex items-center justify-end gap-1.5" onClick={(e) => e.stopPropagation()}>
                                  <button
                                    onClick={() => handleOpenDetail(record)}
                                    className="text-xs text-cyan-600 hover:text-cyan-700 px-1.5 py-1"
                                  >
                                    {isSelected ? 'Hide' : 'View'}
                                  </button>
                                  {['DRAFT', 'REJECTED'].includes(record.status) && (
                                    <>
                                      <button
                                        onClick={async () => {
                                          setDraftActionId(record.id);
                                          try {
                                            const recalculated = await payrollService.recalculateDraftPayroll(record.id);
                                            if (detailRecord?.id === record.id) {
                                              setDetailRecord(recalculated);
                                              setDetailComponents(recalculated.components);
                                              setRemovedComponentIds([]);
                                              setDetailDirty(false);
                                            }
                                            toast.success('Payroll recalculated from latest salary structure.');
                                            await fetchPayrollRecords();
                                          } catch {
                                            toast.error('Could not recalculate payroll.');
                                          } finally {
                                            setDraftActionId(null);
                                          }
                                        }}
                                        disabled={draftActionId === record.id}
                                        className="text-xs border border-cyan-300 text-cyan-700 px-2 py-1 rounded hover:bg-cyan-50 disabled:opacity-50"
                                        title="Recompute from employee's latest salary structure"
                                      >
                                        {draftActionId === record.id ? '…' : 'Recalc'}
                                      </button>
                                      <button
                                        onClick={async () => {
                                          if (!confirm('Delete this draft payroll record?')) return;
                                          setDraftActionId(record.id);
                                          try {
                                            await payrollService.deleteDraftPayroll(record.id);
                                            toast.success('Draft deleted.');
                                            if (detailRecord?.id === record.id) setDetailRecord(null);
                                            await fetchPayrollRecords();
                                          } catch {
                                            toast.error('Could not delete draft.');
                                          } finally {
                                            setDraftActionId(null);
                                          }
                                        }}
                                        disabled={draftActionId === record.id}
                                        className="text-xs text-red-600 hover:text-red-700 px-1.5 py-1 disabled:opacity-50"
                                      >
                                        Delete
                                      </button>
                                      <button
                                        onClick={() => {
                                          if (confirm('Submit this payroll for Super Admin approval?')) {
                                            handleSubmit(record.id);
                                          }
                                        }}
                                        disabled={submittingId === record.id}
                                        className="text-xs bg-green-600 text-white px-2 py-1 rounded hover:bg-green-700 disabled:opacity-50"
                                      >
                                        {submittingId === record.id ? '...' : 'Submit'}
                                      </button>
                                    </>
                                  )}
                                  {record.status === 'APPROVED' && !record.lockedAt && (
                                    <button
                                      onClick={() => handleLockRecord(record)}
                                      disabled={recordLifecycleBusy === record.id}
                                      className="text-xs bg-amber-500 text-white px-2 py-1 rounded hover:bg-amber-600 disabled:opacity-50"
                                    >
                                      {recordLifecycleBusy === record.id ? '...' : 'Lock'}
                                    </button>
                                  )}
                                  {record.status === 'APPROVED' && record.lockedAt && !record.paidAt && (
                                    <>
                                      <button
                                        onClick={() => handleMarkPaid(record)}
                                        disabled={recordLifecycleBusy === record.id}
                                        className="text-xs bg-emerald-600 text-white px-2 py-1 rounded hover:bg-emerald-700 disabled:opacity-50"
                                      >
                                        {recordLifecycleBusy === record.id ? '...' : 'Paid'}
                                      </button>
                                      <button
                                        onClick={() => handleUnlockRecord(record)}
                                        disabled={recordLifecycleBusy === record.id}
                                        className="text-xs border border-slate-300 text-slate-700 px-2 py-1 rounded hover:bg-slate-100 disabled:opacity-50"
                                        title="Authorized unlock — a correction reason is recorded in the audit log"
                                      >
                                        Unlock
                                      </button>
                                    </>
                                  )}
                                  {record.status === 'APPROVED' && record.paidAt && (
                                    <span className="text-xs text-emerald-600">Paid</span>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Detail panel: editable monthly payout */}
              {/* End Payroll Records table container */}
            </div>

            {detailRecord && (
              <div
                className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
                onClick={handleCloseDetail}
              >
                <div
                  className="bg-white rounded-xl border border-slate-200 w-full max-w-4xl max-h-[90vh] flex flex-col shadow-2xl overflow-hidden"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="px-6 py-4 border-b border-slate-200 bg-slate-50 flex items-center justify-between">
                    <div>
                      <h3 className="text-[15px] font-semibold text-slate-900">
                        Payout Detail — {detailRecord.employeeName || `Record #${detailRecord.id}`}
                        {detailRecord.employeeCode && (
                          <span className="ml-2 text-xs font-normal text-slate-500">({detailRecord.employeeCode})</span>
                        )}
                      </h3>
                      <p className="text-[12px] text-slate-500">
                        {monthNames[detailRecord.month - 1]} {detailRecord.year} · Status: {detailRecord.status.replace('_', ' ')}
                      </p>
                    </div>
                    <div className="flex items-center gap-3">
                      {detailDirty && (
                        <>
                          <button onClick={() => { setDetailComponents(detailRecord.components); setRemovedComponentIds([]); setDetailDirty(false); }} className="text-xs text-slate-600 hover:text-slate-800">Discard</button>
                          <button onClick={handleDetailSave} disabled={detailSaving} className="text-xs bg-cyan-600 text-white px-3 py-1.5 rounded-lg hover:bg-cyan-700 disabled:opacity-50">
                            {detailSaving ? 'Saving…' : 'Save Changes'}
                          </button>
                        </>
                      )}
                      <button onClick={handleCloseDetail} className="text-xs px-2.5 py-1 rounded border border-slate-200 bg-white text-slate-600 hover:text-slate-900">Close</button>
                    </div>
                  </div>
                  <div className="p-6 overflow-y-auto flex-1">
                    {(() => {
                      const snap = detailRecord.attendanceSummary ?? (detailRecord as unknown as {
                        inputSnapshot?: {
                          workingDays?: number | null;
                          presentDays?: number | null;
                          lopDays?: number | null;
                          prorationFactor?: number | null;
                        } | null;
                      }).inputSnapshot;
                      const lwpComp = detailComponents.find(
                        (c) => c.type === 'DEDUCTION' && /\bLWP\b/i.test(c.name)
                      );
                      const parsedLwpFromComp = lwpComp
                        ? Number(lwpComp.name.match(/([\d.]+)\s*day/i)?.[1] ?? 0)
                        : 0;
                      const fallbackCalDays = new Date(detailRecord.year, detailRecord.month, 0).getDate();
                      const workingDays = Number(snap?.workingDays ?? (lwpComp ? fallbackCalDays : 0));
                      const lopDays = Number(snap?.lopDays ?? (lwpComp ? parsedLwpFromComp : 0));
                      const presentDays = Number(snap?.presentDays ?? (lwpComp ? Math.max(0, workingDays - lopDays) : 0));
                      const plDays = Number((snap as { plDays?: number } | null)?.plDays ?? 0);
                      const slDays = Number((snap as { slDays?: number } | null)?.slDays ?? 0);
                      const coDays = Number((snap as { coDays?: number } | null)?.coDays ?? 0);
                      const factor = Number(snap?.prorationFactor ?? 1);
                      const grossEarnings = detailComponents
                        .filter((c) => c.type === 'EARNING')
                        .reduce((s, c) => s + Number(c.amount), 0);
                      const explicitLwp = lwpComp ? Number(lwpComp.amount) : null;
                      const fullGross = explicitLwp !== null
                        ? grossEarnings
                        : (factor > 0 && factor < 1 ? Math.round(grossEarnings / factor) : grossEarnings);
                      const lwpDeduction = explicitLwp !== null
                        ? explicitLwp
                        : (factor > 0 && factor < 1 ? Math.max(0, Math.round(fullGross - grossEarnings)) : 0);
                      const isRecordMutable = !detailRecord.lockedAt && !['PENDING_APPROVAL', 'APPROVED', 'LOCKED', 'PAID'].includes(detailRecord.status);
                      if (!workingDays && !lopDays) {
                        return (
                          <div className="mb-3 rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 text-[12px] text-slate-600 flex flex-wrap items-center justify-between gap-2">
                            <span>No attendance/LWP snapshot recorded on this record.</span>
                            {isRecordMutable && (
                              <button
                                type="button"
                                disabled={lwpOverrideBusy}
                                onClick={async () => {
                                  setLwpOverrideBusy(true);
                                  try {
                                    const updated = await payrollService.recalculateDraftPayroll(detailRecord.id);
                                    setDetailRecord(updated);
                                    setDetailComponents(updated.components);
                                    setLwpOverrideInput(String(updated.attendanceSummary?.lopDays ?? 0));
                                    toast.success('Recalculated from attendance.');
                                    fetchPayrollRecords();
                                  } catch {
                                    toast.error('Could not recalculate.');
                                  } finally {
                                    setLwpOverrideBusy(false);
                                  }
                                }}
                                className="rounded bg-cyan-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-cyan-700 disabled:opacity-50"
                              >
                                {lwpOverrideBusy ? 'Recalculating…' : 'Load LWP from Attendance'}
                              </button>
                            )}
                          </div>
                        );
                      }
                      return (
                        <div className={`mb-3 rounded-lg border px-3.5 py-2.5 text-[12px] space-y-2 ${
                          lopDays > 0
                            ? 'border-amber-200 bg-amber-50/70 text-amber-950'
                            : 'border-slate-200 bg-white text-slate-700'
                        }`}>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span>
                              Paid Days: <strong>{presentDays}/{workingDays}</strong>
                              <span className="ml-3 text-slate-600">
                                PL: <strong>{plDays}</strong> · SL: <strong>{slDays}</strong> · CO: <strong>{coDays}</strong>
                              </span>
                              {lopDays > 0 && (
                                <span className="ml-3 text-red-700">
                                  LWP: <strong>{lopDays} day(s)</strong>
                                </span>
                              )}
                            </span>
                            {lwpDeduction > 0 && (
                              <span className="text-red-700 font-medium">
                                LWP Deduction: −{formatCurrency(lwpDeduction)}
                                <span className="ml-1 font-normal text-slate-600">
                                  (({formatCurrency(fullGross)} / {workingDays} days) × {lopDays} days)
                                </span>
                              </span>
                            )}
                          </div>
                          {isRecordMutable && (
                            <div className="flex flex-wrap items-center gap-2 border-t border-slate-200/70 pt-2">
                              <span className="text-[11px] font-medium text-slate-600">HR LWP Override:</span>
                              <input
                                type="number"
                                step="0.5"
                                min="0"
                                max={workingDays}
                                value={lwpOverrideInput}
                                onChange={(e) => setLwpOverrideInput(e.target.value)}
                                className="w-20 rounded border border-slate-300 bg-white px-2 py-0.5 text-[12px] text-slate-900"
                              />
                              <button
                                type="button"
                                disabled={lwpOverrideBusy}
                                onClick={() => void handleApplyLwpOverride()}
                                className="rounded bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-slate-900 disabled:opacity-50"
                              >
                                {lwpOverrideBusy ? 'Updating…' : 'Apply LWP'}
                              </button>
                              {lopDays > 0 && (
                                <button
                                  type="button"
                                  disabled={lwpOverrideBusy}
                                  onClick={() => void handleApplyLwpOverride(0)}
                                  className="rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                                >
                                  Mark All LWP as Paid (0 LWP)
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })()}
                    {detailComponents.length === 0 ? (
                      <p className="text-[13px] text-slate-500">No components for this record.</p>
                    ) : (
                      <table className="w-full">
                        <thead className="bg-white">
                          <tr>
                            <th className="px-4 py-2 text-left text-[11px] font-medium text-slate-500 uppercase">Component</th>
                            <th className="px-4 py-2 text-left text-[11px] font-medium text-slate-500 uppercase">Type</th>
                            <th className="px-4 py-2 text-right text-[11px] font-medium text-slate-500 uppercase">Amount</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {detailComponents
                            .map((comp, idx) => ({ comp, idx }))
                            .sort((a, b) => {
                              const aLwp = a.comp.type === 'DEDUCTION' && /\bLWP\b/i.test(a.comp.name) ? 1 : 0;
                              const bLwp = b.comp.type === 'DEDUCTION' && /\bLWP\b/i.test(b.comp.name) ? 1 : 0;
                              return aLwp - bLwp;
                            })
                            .map(({ comp, idx }) => {
                            const isMemo = comp.type === 'MEMO';
                            const isMutable = !detailRecord.lockedAt && !['PENDING_APPROVAL', 'APPROVED', 'LOCKED', 'PAID'].includes(detailRecord.status);
                            const canRemove = isMutable && !isMemo && (!comp.id || !comp.salaryComponentId);
                            return (
                            <tr key={comp.id || `new-${idx}`}>
                              <td className="px-4 py-2.5 text-[13px] text-slate-800">
                                {comp.name}
                                {canRemove && (
                                  <button
                                    type="button"
                                    onClick={() => handleRemoveDetailComponent(idx)}
                                    className="ml-2 text-xs text-red-500 hover:text-red-700"
                                    title="Remove component"
                                  >
                                    ×
                                  </button>
                                )}
                              </td>
                              <td className="px-4 py-2.5 text-[12px]">
                                <span className={`px-2 py-0.5 rounded-full ${
                                  comp.type === 'EARNING'
                                    ? 'bg-emerald-50 text-emerald-700'
                                    : comp.type === 'MEMO'
                                      ? 'bg-slate-100 text-slate-600'
                                      : 'bg-red-50 text-red-700'
                                }`}>
                                  {comp.type === 'MEMO' ? 'EMPLOYER' : comp.type}
                                </span>
                              </td>
                              <td className="px-4 py-2.5 text-right">
                                <input
                                  type="number"
                                  step="0.01"
                                  value={comp.amount}
                                  disabled={!isMutable || isMemo}
                                  onChange={(e) => handleDetailAmountChange(idx, e.target.value)}
                                  className={`w-28 px-2 py-1 text-right text-[13px] border rounded ${isMutable && !isMemo ? 'border-cyan-300 bg-white focus:ring-2 focus:ring-cyan-500' : 'border-slate-200 bg-slate-100 text-slate-500'} focus:outline-none disabled:opacity-60`}
                                />
                              </td>
                            </tr>
                            );
                          })}
                        </tbody>
                        <tfoot className="bg-white">
                          <tr>
                            <td colSpan={2} className="px-4 py-2 text-[12px] font-medium text-slate-600 text-right">Net Pay</td>
                            <td className="px-4 py-2 text-right text-[13px] font-semibold text-slate-900">
                              {formatCurrency(detailComponents.filter((c) => c.type === 'EARNING').reduce((s, c) => s + Number(c.amount), 0) - detailComponents.filter((c) => c.type === 'DEDUCTION').reduce((s, c) => s + Number(c.amount), 0))}
                            </td>
                          </tr>
                        </tfoot>
                      </table>
                    )}
                  </div>
                  <div className="px-6 pb-6 pt-2 border-t border-slate-100 bg-slate-50/50">
                    {!detailRecord.lockedAt && !['PENDING_APPROVAL', 'APPROVED', 'LOCKED', 'PAID'].includes(detailRecord.status) && (
                      <div className="pt-3 border-t border-slate-200">
                        <p className="text-[11px] font-medium text-slate-600 uppercase mb-2">
                          Add Component (Addition / Deduction)
                        </p>
                        <div className="flex items-center gap-2 flex-wrap">
                          <select
                            value={addHeaderCode}
                            onChange={(e) => setAddHeaderCode(e.target.value)}
                            className="flex-1 min-w-[160px] px-2.5 py-1.5 text-[12px] border border-slate-200 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-cyan-500"
                          >
                            <option value="">Select salary header…</option>
                            {payheads
                              .filter((h) => h.isActive && !/employer/i.test(h.name) && !/_ER$/i.test(h.code))
                              .map((h) => (
                                <option key={h.id} value={h.code}>
                                  {h.name} ({h.type})
                                </option>
                              ))}
                          </select>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            placeholder="Amount"
                            value={addHeaderAmount}
                            onChange={(e) => setAddHeaderAmount(e.target.value)}
                            className="w-28 px-2.5 py-1.5 text-[12px] text-right border border-slate-200 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-cyan-500"
                          />
                          <button
                            type="button"
                            onClick={handleAddDetailComponent}
                            className="px-3 py-1.5 bg-cyan-600 text-white text-[12px] rounded-lg hover:bg-cyan-700"
                          >
                            + Add
                          </button>
                        </div>
                        <p className="mt-1.5 text-[11px] text-slate-500">
                          Click Save above to include added components in this month&apos;s payout before freezing/approving.
                        </p>
                      </div>
                    )}
                    {detailRecord.status === 'PENDING_APPROVAL' && !detailRecord.lockedAt && (
                      <p className="mt-3 text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                        This record is submitted for approval and cannot be edited.
                      </p>
                    )}
                    {detailRecord.lockedAt && (
                      <p className="mt-3 text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                        This record is locked and immutable. Unlock the period to edit components.
                      </p>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Password-confirmed period lock dialog */}
        {lockDialogOpen && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setLockDialogOpen(false)}>
            <div className="bg-white rounded-xl border border-slate-200 p-6 w-full max-w-sm shadow-xl" onClick={(e) => e.stopPropagation()}>
              <h3 className="text-[15px] font-semibold text-slate-900 mb-1">Lock Payroll Period</h3>
              <p className="text-[12px] text-slate-500 mb-4">
                Locking <strong>{currentPeriod ? `${monthNames[currentPeriod.month - 1]} ${currentPeriod.year}` : 'the period'}</strong> will freeze all approved payroll records. Enter your password to confirm.
              </p>
              {lockError && <p className="text-[12px] text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2 mb-3">{lockError}</p>}
              <input
                type="password"
                value={lockPassword}
                onChange={(e) => setLockPassword(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') handleConfirmLockPeriod(); }}
                placeholder="Enter your password"
                className={`w-full px-3 py-2 border rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500 mb-4 ${lockError ? 'border-red-300' : 'border-slate-300'}`}
                autoFocus
              />
              <div className="flex justify-end gap-2">
                <button onClick={() => setLockDialogOpen(false)} className="px-4 py-2 text-[13px] text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50">Cancel</button>
                <button onClick={handleConfirmLockPeriod} disabled={lockBusy || !lockPassword} className="px-4 py-2 bg-amber-600 text-white text-[13px] rounded-lg hover:bg-amber-700 disabled:opacity-50">
                  {lockBusy ? 'Locking…' : 'Lock Period'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* HR Reopen dialog */}
        {reopenDialogOpen && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setReopenDialogOpen(false)}>
            <div className="bg-white rounded-xl border border-slate-200 p-6 w-full max-w-sm shadow-xl" onClick={(e) => e.stopPropagation()}>
              <h3 className="text-[15px] font-semibold text-slate-900 mb-1">HR Reopen — Authorized Unlock</h3>
              <p className="text-[12px] text-slate-500 mb-4">
                Reopening will unfreeze all locked records in <strong>{currentPeriod ? `${monthNames[currentPeriod.month - 1]} ${currentPeriod.year}` : 'this period'}</strong>. A correction reason is recorded in the audit log.
              </p>
              <textarea
                value={reopenReason}
                onChange={(e) => setReopenReason(e.target.value)}
                placeholder="Correction reason (required)"
                rows={3}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500 mb-4 resize-none"
                autoFocus
              />
              <div className="flex justify-end gap-2">
                <button onClick={() => setReopenDialogOpen(false)} className="px-4 py-2 text-[13px] text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50">Cancel</button>
                <button onClick={handleConfirmReopen} disabled={reopenBusy || !reopenReason.trim()} className="px-4 py-2 bg-amber-600 text-white text-[13px] rounded-lg hover:bg-amber-700 disabled:opacity-50">
                  {reopenBusy ? 'Reopening…' : 'Reopen Period'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </DashboardShell>
  );
}

const inputCls =
  'w-full px-3 py-2 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500';

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="block text-[12px] font-medium text-slate-600 mb-1.5">{label}</label>
      {children}
    </div>
  );
}
