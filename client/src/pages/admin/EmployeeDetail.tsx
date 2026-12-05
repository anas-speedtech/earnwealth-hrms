import { useState, useEffect, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { UserRound, IdCard, CircleDollarSign, FileText, ShieldCheck, Loader2, Upload, Trash2, Link as LinkIcon, Check, RefreshCw, Download, Calculator, Lock, Unlock } from 'lucide-react';
import Header from '../../components/layout/Header';
import DashboardShell from '../../components/layout/DashboardShell';
import Button from '../../components/ui/Button';
import Spinner from '../../components/ui/Spinner';
import { organizationService } from '../../services/organization.service';
import {
  payrollService,
  EmployeePayrollProfile,
  EmployeeDocumentMeta,
  EmployeeDocKind,
  SalaryStructureItem,
} from '../../services/payroll.service';
import { useAuth } from '../../contexts/AuthContext';
import type { EmployeeDetail as EmployeeRecord, Department, PersonalProfileData } from '../../services/organization.service';
import toast from 'react-hot-toast';

const PERSONAL_PROFILE_EMPTY: PersonalProfileData = {
  address: '',
  dateOfBirth: '',
  emergencyContact: '',
  personalEmail: '',
  anniversaryDate: '',
  gender: '',
};

const ROLES_THAT_CAN_EDIT = ['SUPER_ADMIN', 'HR_ADMIN'];

type TabKey = 'personal' | 'official' | 'pf-esi' | 'salary' | 'documents';

const TABS: { key: TabKey; label: string; icon: React.ElementType }[] = [
  { key: 'personal', label: 'Personal', icon: UserRound },
  { key: 'official', label: 'Official', icon: IdCard },
  { key: 'pf-esi', label: 'PF, ESI', icon: ShieldCheck },
  { key: 'salary', label: 'Salary', icon: CircleDollarSign },
  { key: 'documents', label: 'Employee Docs', icon: FileText },
];

const inr = (n: number | string | null | undefined) =>
  `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default function EmployeeDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [tab, setTab] = useState<TabKey>('personal');

  const [employee, setEmployee] = useState<EmployeeRecord | null>(null);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [employees, setEmployees] = useState<{ id: string; name: string; employeeCode: string }[]>([]);
  const [leaveTypes, setLeaveTypes] = useState<{ id: string; name: string }[]>([]);
  const [selectedLeaveTypes, setSelectedLeaveTypes] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const userRole = user?.role || '';
  const canEdit = ROLES_THAT_CAN_EDIT.includes(userRole);

  useEffect(() => {
    async function load() {
      if (!id) return;
      setIsLoading(true);
      setError(null);
      try {
        let page = 1;
        let allItems: { id: string; firstName?: string; lastName?: string; name?: string; employeeCode?: string }[] = [];
        for (;;) {
          const empPage = await organizationService.getEmployees({ page });
          const rows = empPage.data || [];
          allItems = allItems.concat(rows);
          if (page >= empPage.pagination.pages || rows.length === 0) break;
          page += 1;
        }
        const emp = await organizationService.getEmployee(id);
        const depts = await organizationService.getDepartments();
        setEmployee(emp);
        setDepartments(depts.filter((d) => d.isActive));
        let ltItems: { id: string; name: string }[] = [];
        try {
          const lts = await organizationService.getLeaveTypes();
          ltItems = lts.filter((t) => t.isActive).map((t) => ({ id: t.id, name: t.name }));
        } catch { /* non-critical */ }
        setLeaveTypes(ltItems);
        setEmployees(allItems
          .filter((e: { id: string }) => e.id !== id)
          .map((e: { id: string; firstName?: string; lastName?: string; name?: string; employeeCode?: string }) => ({
            id: e.id,
            name: (e.name && e.name.trim()) || ((e.firstName && e.lastName) ? `${e.firstName} ${e.lastName}` : 'Unknown'),
            employeeCode: e.employeeCode || '',
          }))
        );
      } catch {
        setError('Failed to load employee details.');
      } finally {
        setIsLoading(false);
      }
    }
    load();
  }, [id]);

  const displayName = employee
    ? `${employee.firstName} ${employee.lastName}`.trim() || employee.employeeCode
    : (user?.email || 'Employee');

  if (isLoading) {
    return (
      <DashboardShell role={userRole} userName={user?.email || ''} userEmail={user?.email || ''} onLogout={async () => {}}>
        <div className="flex h-screen items-center justify-center"><Spinner size="md" /></div>
      </DashboardShell>
    );
  }

  if (!employee) {
    return (
      <DashboardShell role={userRole} userName={user?.email || ''} userEmail={user?.email || ''} onLogout={async () => {}}>
        <Header title="Employee Not Found" />
        <div className="p-6">
          <p className="text-[13px] text-slate-500">The requested employee could not be found.</p>
          <button onClick={() => navigate('/admin/employees')} className="mt-4 text-[13px] font-medium text-cyan-600 hover:text-cyan-700 hover:underline">Back to Employees</button>
        </div>
      </DashboardShell>
    );
  }

  return (
    <DashboardShell role={userRole} userName={displayName} userEmail={employee.email || ''} onLogout={async () => {}}>
      <Header title={`${employee.firstName} ${employee.lastName}`} subtitle={employee.employeeCode} backTo="/admin/employees" />
      <div className="p-6">
        {error && (
          <div className="mb-5 rounded-xl border border-red-200 bg-red-50 p-4"><p className="text-[13px] text-red-700">{error}</p></div>
        )}

        {/* Left-side tab menu (Team → Accounts style), matching the reference layout */}
        <div className="mb-5 flex gap-6 border-b border-slate-200">
          {TABS.map((t) => (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              className={`relative -mb-px border-b-2 px-1 pb-3 text-[13px] font-medium transition ${
                tab === t.key ? 'border-cyan-500 text-cyan-600' : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {tab === 'personal' && <PersonalTab employeeId={employee.id} canEdit={canEdit} />}
        {tab === 'official' && (
          <OfficialTab
            employee={employee}
            setEmployee={setEmployee}
            departments={departments}
            employees={employees}
            leaveTypes={leaveTypes}
            selectedLeaveTypes={selectedLeaveTypes}
            setSelectedLeaveTypes={setSelectedLeaveTypes}
            canEdit={canEdit}
          />
        )}
        {tab === 'pf-esi' && <PfEsiTab employeeId={employee.id} canEdit={canEdit} />}
        {tab === 'salary' && <SalaryTab employeeId={employee.id} employeeName={`${employee.firstName} ${employee.lastName}`.trim()} canEdit={canEdit} />}
        {tab === 'documents' && <DocumentsTab employeeId={employee.id} canEdit={canEdit} />}
      </div>
    </DashboardShell>
  );
}

/* ============================ helpers shared by tabs ============================ */

const fieldInputClass =
  'h-9 w-full rounded-lg border border-slate-200 bg-white px-3.5 text-[13px] text-slate-900 shadow-sm outline-none transition-all focus:border-cyan-500 focus:ring-4 focus:ring-cyan-500/10';

function Card({ title, subtitle, children, action }: { title: string; subtitle?: string; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-slate-200/80 bg-white p-6 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_8px_24px_-16px_rgba(15,23,42,0.12)]">
      <div className="mb-4 flex items-center justify-between gap-4">
        <div>
          <h3 className="text-[15px] font-bold tracking-tight text-slate-900">{title}</h3>
          {subtitle && <p className="mt-0.5 text-xs text-slate-400">{subtitle}</p>}
        </div>
        {action}
      </div>
      {children}
    </div>
  );
}

function ReadField({ label, value, children }: { label: string; value?: string; children?: React.ReactNode }) {
  return (
    <div>
      <label className="mb-1.5 block text-[12px] font-medium text-slate-600">{label}</label>
      {children || <p className="text-[13px] font-semibold text-slate-900">{value || '—'}</p>}
    </div>
  );
}

function EditableField({ label, value, onChange, type = 'text' }: { label: string; value: string; onChange: (v: string) => void; type?: string }) {
  return (
    <div>
      <label className="mb-1.5 block text-[12px] font-medium text-slate-600">{label}</label>
      <input type={type} value={value} onChange={(e) => onChange(e.target.value)} className={fieldInputClass} />
    </div>
  );
}

function EditableDate({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <div>
      <label className="mb-1.5 block text-[12px] font-medium text-slate-600">{label}</label>
      <input type="date" value={value} onChange={(e) => onChange(e.target.value)} className={fieldInputClass} />
    </div>
  );
}

function EditableSelect({ label, value, options, onChange, noneLabel }: { label: string; value: string; options: { value: string; label: string }[]; onChange: (v: string) => void; noneLabel?: string }) {
  return (
    <div>
      <label className="mb-1.5 block text-[12px] font-medium text-slate-600">{label}</label>
      <select value={value} onChange={(e) => onChange(e.target.value)} className={fieldInputClass}>
        <option value="">{noneLabel || 'Select...'}</option>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </div>
  );
}

function formatDate(raw: string | null | undefined): string {
  if (!raw) return '—';
  const m = String(raw).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw);
  return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
}

/* ============================ 1 · PERSONAL ============================ */

function PersonalTab({ employeeId, canEdit }: { employeeId: string; canEdit: boolean }) {
  const [personal, setPersonal] = useState<PersonalProfileData | null>(null);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<PersonalProfileData>(PERSONAL_PROFILE_EMPTY);

  useEffect(() => {
    let mounted = true;
    organizationService.getPersonalProfile(employeeId)
      .then((p) => { if (mounted) setPersonal(p); })
      .catch(() => { if (mounted) setPersonal(PERSONAL_PROFILE_EMPTY); });
    return () => { mounted = false; };
  }, [employeeId]);

  const start = () => { setDraft(personal || PERSONAL_PROFILE_EMPTY); setEditing(true); };
  const update = (field: keyof PersonalProfileData, value: string) => setDraft((p) => ({ ...p, [field]: value }));

  const save = async () => {
    setSaving(true);
    try {
      const saved = await organizationService.updatePersonalProfile(employeeId, draft);
      setPersonal(saved);
      setEditing(false);
      toast.success('Personal details saved.');
    } catch {
      toast.error('Could not save personal details.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card
      title="Personal Information"
      subtitle="Address, date of birth & contacts — maintained by HR (employee is view-only)."
      action={canEdit && !editing && <Button size="sm" onClick={start}>Edit</Button>}
    >
      {editing ? (
        <div className="space-y-5">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="md:col-span-2">
              <label className="mb-1.5 block text-[12px] font-medium text-slate-600">Address</label>
              <textarea value={draft.address} onChange={(e) => update('address', e.target.value)} rows={2}
                className="w-full rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-[13px] shadow-sm outline-none focus:border-cyan-500 focus:ring-4 focus:ring-cyan-500/10" />
            </div>
            <EditableDate label="Date of Birth" value={draft.dateOfBirth} onChange={(v) => update('dateOfBirth', v)} />
            <EditableSelect
              label="Gender"
              value={draft.gender || ''}
              onChange={(v) => update('gender', v)}
              noneLabel="Not set"
              options={[
                { value: 'MALE', label: 'Male' },
                { value: 'FEMALE', label: 'Female' },
              ]}
            />
            <EditableDate label="Anniversary Date" value={draft.anniversaryDate} onChange={(v) => update('anniversaryDate', v)} />
            <EditableField label="Emergency Contact" value={draft.emergencyContact} onChange={(v) => update('emergencyContact', v)} />
            <EditableField label="Personal Email" value={draft.personalEmail} onChange={(v) => update('personalEmail', v)} type="email" />
          </div>
          <div className="flex items-center gap-3 border-t border-slate-100 pt-4">
            <Button onClick={save} isLoading={saving}>{saving ? 'Saving…' : 'Save Personal Details'}</Button>
            <Button variant="secondary" onClick={() => setEditing(false)}>Cancel</Button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <div className="md:col-span-2"><ReadField label="Address" value={personal?.address || '—'} /></div>
          <ReadField label="Date of Birth" value={personal?.dateOfBirth ? formatDate(personal.dateOfBirth) : '—'} />
          <ReadField label="Gender" value={personal?.gender === 'MALE' ? 'Male' : personal?.gender === 'FEMALE' ? 'Female' : '—'} />
          <ReadField label="Anniversary Date" value={personal?.anniversaryDate ? formatDate(personal.anniversaryDate) : '—'} />
          <ReadField label="Emergency Contact" value={personal?.emergencyContact || '—'} />
          <ReadField label="Personal Email" value={personal?.personalEmail || '—'} />
        </div>
      )}
    </Card>
  );
}

/* ============================ 2 · OFFICIAL ============================ */

function OfficialTab({
  employee, setEmployee, departments, employees, leaveTypes, selectedLeaveTypes, setSelectedLeaveTypes, canEdit,
}: {
  employee: EmployeeRecord;
  setEmployee: React.Dispatch<React.SetStateAction<EmployeeRecord | null>>;
  departments: Department[];
  employees: { id: string; name: string; employeeCode: string }[];
  leaveTypes: { id: string; name: string }[];
  selectedLeaveTypes: string[];
  setSelectedLeaveTypes: React.Dispatch<React.SetStateAction<string[]>>;
  canEdit: boolean;
}) {
  const { id } = useParams<{ id: string }>();
  const [isEditing, setIsEditing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [success, setSuccess] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const employmentOptions = [
    { value: 'ACTIVE', label: 'Active' },
    { value: 'INACTIVE', label: 'Inactive' },
  ];

  const handleSave = async () => {
    if (!employee || !id) return;
    setIsSaving(true);
    setFormError(null);
    try {
      const payload: {
        employeeCode?: string; firstName?: string; lastName?: string; designation?: string;
        grade?: string | null; worksSaturday?: boolean; departmentId?: string; joiningDate?: string;
        status?: string; reportingManagerId?: number | null; leaveTypes?: string[];
      } = {};
      if (employee.firstName) payload.firstName = employee.firstName;
      if (employee.lastName) payload.lastName = employee.lastName;
      if (employee.employeeCode) payload.employeeCode = employee.employeeCode;
      if (employee.designation?.name) payload.designation = employee.designation.name;
      payload.grade = employee.grade?.trim() ? employee.grade : null;
      payload.worksSaturday = Boolean(employee.worksSaturday);
      payload.departmentId = employee.department?.id;
      payload.status = employee.status;
      if (employee.joiningDate) payload.joiningDate = new Date(employee.joiningDate).toISOString().split('T')[0];
      if (employee.manager?.id) payload.reportingManagerId = Number(employee.manager.id);
      if (selectedLeaveTypes.length > 0) payload.leaveTypes = selectedLeaveTypes;

      const updated = await organizationService.updateEmployee(id, payload);
      setEmployee((prev) => (prev ? { ...prev, ...(updated as EmployeeRecord) } : prev));
      setIsEditing(false);
      setSuccess('Employee updated successfully.');
      setTimeout(() => setSuccess(null), 3000);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to update employee.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleToggleStatus = async () => {
    if (!id || !employee) return;
    setIsSaving(true);
    try {
      const result = employee.status === 'ACTIVE'
        ? await organizationService.deactivateEmployee(id)
        : await organizationService.activateEmployee(id);
      setEmployee((prev) => (prev ? { ...prev, status: result.status } : prev));
      setSuccess('Employee status updated.');
      setTimeout(() => setSuccess(null), 3000);
    } catch {
      setFormError('Failed to update employee status.');
    } finally {
      setIsSaving(false);
    }
  };

  const setField = (patch: Partial<EmployeeRecord>) => setEmployee((p) => (p ? { ...p, ...patch } : p));

  return (
    <div className="space-y-5">
    <Card
      title="Official Details"
      subtitle={`Joining, designation, department & reporting — ${employee.email}`}
      action={
        <div className="flex items-center gap-2">
          {canEdit && !isEditing && <Button size="sm" onClick={() => setIsEditing(true)}>Edit</Button>}
          {canEdit && (
            <Button size="sm" onClick={handleToggleStatus} disabled={isSaving}
              variant={employee.status === 'ACTIVE' ? 'danger' : 'secondary'}
              className={employee.status !== 'ACTIVE' ? 'border-emerald-200 text-emerald-700 hover:bg-emerald-50' : ''}>
              {employee.status === 'ACTIVE' ? 'Deactivate' : 'Activate'}
            </Button>
          )}
        </div>
      }
    >
      {success && <div className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-[13px] text-emerald-700">{success}</div>}
      {formError && <div className="mb-4 rounded-lg border border-red-200 bg-red-50 p-3 text-[13px] text-red-700">{formError}</div>}

      {isEditing ? (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <EditableField label="Employee Code" value={employee.employeeCode} onChange={(v) => setField({ employeeCode: v })} />
          <div>
            <label className="mb-1.5 block text-[12px] font-medium text-slate-600">Name</label>
            <div className="flex gap-2">
              <input value={employee.firstName} onChange={(e) => setField({ firstName: e.target.value })} placeholder="First name" className={fieldInputClass} />
              <input value={employee.lastName} onChange={(e) => setField({ lastName: e.target.value })} placeholder="Last name" className={fieldInputClass} />
            </div>
          </div>
          <EditableField label="Designation" value={employee.designation?.name || ''} onChange={(v) => setField({ designation: v ? { id: '', name: v } : null })} />
          <EditableField label="Grade" value={employee.grade || ''} onChange={(v) => setField({ grade: v })} />
          <div>
            <label className="mb-1.5 block text-[12px] font-medium text-slate-600">Works on Saturday</label>
            <label className="flex items-center gap-2 text-[13px] text-slate-700">
              <input type="checkbox" checked={Boolean(employee.worksSaturday)}
                onChange={(e) => setField({ worksSaturday: e.target.checked })}
                className="h-4 w-4 rounded border-slate-300 text-cyan-600 focus:ring-cyan-500" />
              <span>Saturday is a working day (not weekly off)</span>
            </label>
          </div>
          <EditableDate label="Joining Date" value={employee.joiningDate ? new Date(employee.joiningDate).toISOString().split('T')[0] : ''} onChange={(v) => setField({ joiningDate: v })} />
          <EditableSelect label="Department" value={employee.department?.id || ''} options={departments.map((d) => ({ value: d.id, label: d.name }))}
            onChange={(v) => { const dept = departments.find((d) => d.id === v); setField({ department: dept ? { id: dept.id, name: dept.name } : null }); }} />
          <EditableSelect label="Status" value={employee.status} options={employmentOptions} onChange={(v) => setField({ status: v })} />
          <EditableSelect label="Reporting Manager" value={employee.manager?.id || ''}
            options={employees.map((e) => ({ value: e.id, label: `${e.name} (${e.employeeCode})` }))}
            noneLabel="— None (top-level / founder) —"
            onChange={(v) => setField({ manager: v ? { id: v, name: employees.find((e) => e.id === v)?.name || '' } : null })} />

          {leaveTypes.length > 0 && (
            <div className="md:col-span-2">
              <label className="mb-1.5 block text-[12px] font-medium text-slate-600">Leave Types</label>
              <p className="mb-2 text-xs text-slate-400">Select the leave types this employee is entitled to.</p>
              <div className="flex flex-wrap gap-2">
                {leaveTypes.map((lt) => {
                  const checked = selectedLeaveTypes.includes(lt.id);
                  return (
                    <label key={lt.id} className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[13px] transition ${checked ? 'border-cyan-300 bg-cyan-50 text-cyan-700' : 'border-slate-200 bg-white text-slate-600'}`}>
                      <input type="checkbox" checked={checked}
                        onChange={(e) => setSelectedLeaveTypes(e.target.checked ? [...selectedLeaveTypes, lt.id] : selectedLeaveTypes.filter((x) => x !== lt.id))}
                        className="rounded border-slate-300 text-cyan-600 focus:ring-cyan-500" />
                      {lt.name}
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          <div className="md:col-span-2 flex items-center gap-3 border-t border-slate-100 pt-5">
            <Button onClick={handleSave} isLoading={isSaving}>{isSaving ? 'Saving…' : 'Save Changes'}</Button>
            <Button variant="secondary" onClick={() => setIsEditing(false)}>Cancel</Button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <ReadField label="Employee Code" value={employee.employeeCode} />
          <ReadField label="Email" value={employee.email} />
          <ReadField label="Department" value={employee.department?.name || '—'} />
          <ReadField label="Designation" value={employee.designation?.name || '—'} />
          <ReadField label="Grade" value={employee.grade || '—'} />
          <ReadField label="Works on Saturday" value={employee.worksSaturday ? 'Yes — Saturday is a working day' : 'No — Saturday is weekly off'} />
          <ReadField label="Reporting Manager" value={employee.manager?.name || '— (top-level)'} />
          <ReadField label="Joining Date" value={formatDate(employee.joiningDate)} />
          <ReadField label="Account Status">
            <span className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${employee.accountStatus === 'ACTIVE' ? 'bg-emerald-50 text-emerald-700 ring-emerald-200' : 'bg-slate-100 text-slate-600 ring-slate-200'}`}>
              {employee.accountStatus}
            </span>
          </ReadField>
        </div>
      )}
    </Card>

    {canEdit && (
      <OffboardingFnfCard
        employeeId={employee.id}
        employeeName={`${employee.firstName} ${employee.lastName}`.trim()}
        isActive={employee.accountStatus === 'ACTIVE'}
        onOffboarded={() => setEmployee({ ...employee, accountStatus: 'INACTIVE' })}
      />
    )}
    </div>
  );
}

function OffboardingFnfCard({
  employeeId,
  employeeName,
  isActive,
  onOffboarded,
}: {
  employeeId: string;
  employeeName: string;
  isActive: boolean;
  onOffboarded: () => void;
}) {
  const [lwd, setLwd] = useState(new Date().toISOString().slice(0, 10));
  const [reason, setReason] = useState('');
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof payrollService.getFnfPreview>> | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [offboarding, setOffboarding] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const runPreview = async () => {
    if (!lwd) { toast.error('Select a Last Working Date.'); return; }
    setLoadingPreview(true);
    try {
      setPreview(await payrollService.getFnfPreview(employeeId, lwd));
    } catch {
      toast.error('Could not calculate F&F settlement preview.');
    } finally {
      setLoadingPreview(false);
    }
  };

  const handleOffboard = async () => {
    setOffboarding(true);
    try {
      await payrollService.offboardEmployee(employeeId, { lastWorkingDate: lwd, reason });
      toast.success(`${employeeName} has been offboarded and deactivated.`);
      setConfirmOpen(false);
      onOffboarded();
    } catch {
      toast.error('Could not complete offboarding.');
    } finally {
      setOffboarding(false);
    }
  };

  return (
    <Card
      title="Offboarding & Full & Final (F&F) Settlement"
      subtitle="Calculate pro-rata salary, paid leave encashment, and loan recovery as of Last Working Date."
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-end gap-4">
          <div>
            <label className="mb-1.5 block text-[12px] font-medium text-slate-600">Last Working Date</label>
            <input type="date" value={lwd} onChange={(e) => setLwd(e.target.value)} className={fieldInputClass} />
          </div>
          <div className="flex-1 min-w-[200px]">
            <label className="mb-1.5 block text-[12px] font-medium text-slate-600">Exit Reason (optional)</label>
            <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Resignation, End of contract" className={fieldInputClass} />
          </div>
          <Button variant="secondary" onClick={runPreview} isLoading={loadingPreview}>
            Preview F&amp;F
          </Button>
        </div>

        {preview && (
          <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4 text-[13px]">
              <div>
                <p className="text-[11px] font-semibold uppercase text-slate-400">Pro-Rata Salary ({preview.proRataDays}/{preview.daysInMonth}d)</p>
                <p className="mt-0.5 font-bold text-slate-900">{inr(preview.proRataSalary)}</p>
              </div>
              <div>
                <p className="text-[11px] font-semibold uppercase text-slate-400">Leave Encashment ({preview.unusedPaidLeaveDays}d)</p>
                <p className="mt-0.5 font-bold text-emerald-700">{inr(preview.leaveEncashment)}</p>
              </div>
              <div>
                <p className="text-[11px] font-semibold uppercase text-slate-400">Loan / Advance Recovery</p>
                <p className="mt-0.5 font-bold text-red-600">− {inr(preview.outstandingLoans)}</p>
              </div>
              <div>
                <p className="text-[11px] font-semibold uppercase text-slate-400">Net F&amp;F Payable</p>
                <p className="mt-0.5 text-[15px] font-bold text-slate-900">{inr(preview.netFnfPayable)}</p>
              </div>
            </div>

            {isActive && (
              <div className="mt-4 flex items-center justify-end gap-3 border-t border-slate-200 pt-3">
                {!confirmOpen ? (
                  <Button size="sm" variant="secondary" onClick={() => setConfirmOpen(true)}>
                    Complete Offboarding &amp; Deactivate
                  </Button>
                ) : (
                  <>
                    <span className="text-xs text-red-600 font-medium">Deactivate {employeeName} &amp; log F&amp;F?</span>
                    <Button size="sm" onClick={handleOffboard} isLoading={offboarding}>Confirm Offboarding</Button>
                    <Button size="sm" variant="secondary" onClick={() => setConfirmOpen(false)}>Cancel</Button>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}

/* ============================ 3 · PF & ESI ============================ */

function PfEsiTab({ employeeId, canEdit }: { employeeId: string; canEdit: boolean }) {
  const [profile, setProfile] = useState<EmployeePayrollProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [pfApplicable, setPfApplicable] = useState(false);
  const [esiApplicable, setEsiApplicable] = useState(false);
  const [uan, setUan] = useState('');
  const [esicNumber, setEsicNumber] = useState('');
  const [pan, setPan] = useState('');

  useEffect(() => {
    let mounted = true;
    payrollService.getEmployeePayrollProfile(employeeId)
      .then((p) => {
        if (!mounted) return;
        setProfile(p);
        if (p) {
          setPfApplicable(Boolean(p.pfApplicable));
          setEsiApplicable(Boolean(p.esiApplicable));
          setUan(p.uan || '');
          setEsicNumber(p.esicNumber || '');
          setPan(p.pan || '');
        }
      })
      .catch(() => { if (mounted) setProfile(null); })
      .finally(() => { if (mounted) setLoading(false); });
    return () => { mounted = false; };
  }, [employeeId]);

  const save = async () => {
    setSaving(true);
    try {
      const payload: Partial<EmployeePayrollProfile> = { pfApplicable, esiApplicable };
      if (pfApplicable) payload.uan = uan.trim() || null;
      else payload.uan = null;
      if (esiApplicable) payload.esicNumber = esicNumber.trim() || null;
      else payload.esicNumber = null;
      payload.pan = pan.trim() || null;
      const saved = await payrollService.saveEmployeePayrollProfile(employeeId, payload);
      setProfile(saved);
      toast.success('PF / ESI details saved.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save PF / ESI details.');
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <div className="py-10 text-center text-[13px] text-slate-500"><Loader2 size={16} className="mr-2 inline animate-spin" />Loading PF / ESI details…</div>;

  return (
    <div className="space-y-5">
    <Card
      title="PF & ESI Details"
      subtitle="Statutory eligibility. Ticking PF shows the UAN field; ticking ESI shows the ESIC number."
      action={canEdit && <Button size="sm" onClick={save} disabled={saving} isLoading={saving}>{saving ? 'Saving…' : 'Save'}</Button>}
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-6">
          <label className="flex items-center gap-2 text-[13px] text-slate-700">
            <input type="checkbox" checked={pfApplicable} onChange={(e) => setPfApplicable(e.target.checked)} disabled={!canEdit}
              className="h-4 w-4 rounded border-slate-300 text-cyan-600 focus:ring-cyan-500" />
            <span className="font-medium">Eligible on PF</span>
          </label>
          <label className="flex items-center gap-2 text-[13px] text-slate-700">
            <input type="checkbox" checked={esiApplicable} onChange={(e) => setEsiApplicable(e.target.checked)} disabled={!canEdit}
              className="h-4 w-4 rounded border-slate-300 text-cyan-600 focus:ring-cyan-500" />
            <span className="font-medium">Eligible on ESIC</span>
          </label>
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          {pfApplicable && (
            <div>
              <label className="mb-1.5 block text-[12px] font-medium text-slate-600">UAN Number</label>
              <input value={uan} onChange={(e) => setUan(e.target.value)} disabled={!canEdit} placeholder="UAN number"
                className={`${fieldInputClass} ${pfApplicable && !uan.trim() ? 'border-amber-300' : ''}`} />
            </div>
          )}
          {esiApplicable && (
            <div>
              <label className="mb-1.5 block text-[12px] font-medium text-slate-600">ESIC Number (ESIN)</label>
              <input value={esicNumber} onChange={(e) => setEsicNumber(e.target.value)} disabled={!canEdit} placeholder="ESIC member number"
                className={`${fieldInputClass} ${esiApplicable && !esicNumber.trim() ? 'border-amber-300' : ''}`} />
            </div>
          )}
          <div>
            <label className="mb-1.5 block text-[12px] font-medium text-slate-600">PAN</label>
            <input value={pan} onChange={(e) => setPan(e.target.value.toUpperCase())} disabled={!canEdit} placeholder="ABCDE1234F"
              className={fieldInputClass} maxLength={10} />
          </div>
        </div>

        {(!pfApplicable && !esiApplicable) && (
          <p className="text-[12px] text-slate-400">No statutory scheme is enabled for this employee. Tick PF or ESIC above to capture the number.</p>
        )}
        {profile && (
          <p className="text-[11px] text-slate-400">
            Tax regime: {profile.taxRegime || 'NEW'} · Voluntary PF rate: {profile.voluntaryPfRate || 'default'}
            {profile.salaryOnHold && ` · Salary on hold: ${profile.holdReason || ''}`}
          </p>
        )}
      </div>
    </Card>
    </div>
  );
}

/* ============================ 4 · SALARY ============================ */

interface TeamSalaryRow {
  code: string;
  name: string;
  type: 'EARNING' | 'DEDUCTION';
  formula: string;
  selected: boolean;
  monthly: number;
  annual: number;
  manualInput: string;
  calculated: boolean;
  calculating: boolean;
}

interface CtcSummary {
  grossMonthly: number;
  grossAnnual: number;
  deductionsMonthly: number;
  deductionsAnnual: number;
  employerMonthly: number;
  employerAnnual: number;
  totalAllDeductionsMonthly: number;
  takeHomeMonthly: number;
  takeHomeAnnual: number;
}

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

function isEmployerContributionRow(r: { code: string; name: string }): boolean {
  const code = String(r.code || '').toUpperCase();
  const name = String(r.name || '');
  return /employer/i.test(name) || /_ER$/.test(code) || /EMPLOYER/.test(code);
}

function getSalaryRowOrderRank(r: { code: string; name: string; type: string }): number {
  const code = String(r.code || '').toUpperCase();
  const name = String(r.name || '');
  const type = String(r.type || '').toUpperCase();
  const isEmployer = isEmployerContributionRow(r);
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
}

function sortTeamSalaryRows(list: TeamSalaryRow[]): TeamSalaryRow[] {
  return [...list].sort((a, b) => getSalaryRowOrderRank(a) - getSalaryRowOrderRank(b));
}

function computeSummaryFromRows(selectedRows: TeamSalaryRow[], monthlyCtc = 0): CtcSummary {
  const grossMonthly = round2(
    selectedRows.filter((r) => r.type === 'EARNING' && !isEmployerContributionRow(r)).reduce((s, r) => s + r.monthly, 0)
  );
  const employerMonthly = round2(
    selectedRows.filter((r) => isEmployerContributionRow(r)).reduce((s, r) => s + r.monthly, 0)
  );
  const deductionsMonthly = round2(
    selectedRows.filter((r) => r.type === 'DEDUCTION' && !isEmployerContributionRow(r)).reduce((s, r) => s + r.monthly, 0)
  );
  // Take-Home = Monthly CTC minus ALL deductions (employee deductions + company contributions)
  const totalAllDeductionsMonthly = round2(deductionsMonthly + employerMonthly);
  const baseCtc = monthlyCtc > 0 ? monthlyCtc : grossMonthly;
  const takeHomeMonthly = round2(baseCtc - totalAllDeductionsMonthly);
  return {
    grossMonthly,
    grossAnnual: round2(grossMonthly * 12),
    deductionsMonthly,
    deductionsAnnual: round2(deductionsMonthly * 12),
    employerMonthly,
    employerAnnual: round2(employerMonthly * 12),
    totalAllDeductionsMonthly,
    takeHomeMonthly,
    takeHomeAnnual: round2(takeHomeMonthly * 12),
  };
}

function SalaryTab({ employeeId, employeeName, canEdit }: { employeeId: string; employeeName: string; canEdit: boolean }) {
  const [annualCtc, setAnnualCtc] = useState('');
  const [structureId, setStructureId] = useState<string | number | null>(null);
  const [isFrozen, setIsFrozen] = useState(false);
  const [frozenAt, setFrozenAt] = useState<string | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadingComponents, setLoadingComponents] = useState(false);
  const [rows, setRows] = useState<TeamSalaryRow[]>([]);
  const [ctcSummary, setCtcSummary] = useState<CtcSummary | null>(null);
  const [saving, setSaving] = useState(false);
  const [unfreezing, setUnfreezing] = useState(false);
  const [history, setHistory] = useState<SalaryStructureItem[]>([]);
  const [expandedHistoryId, setExpandedHistoryId] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const monthlyCtcInput = Number(annualCtc) > 0 ? round2(Number(annualCtc) / 12) : 0;
  const editable = canEdit && !isFrozen;

  // Load any existing saved salary structure for this employee on mount
  useEffect(() => {
    let mounted = true;
    setInitialLoading(true);
    setNote(null);
    Promise.all([
      payrollService.getSalaryStructure(employeeId).catch(() => null),
      payrollService.listPayheads({ activeOnly: true, teamSalaryOnly: true }).catch(() => []),
      payrollService.getSalaryHistory(employeeId).catch(() => []),
    ])
      .then(([existing, payheads, hist]) => {
        if (!mounted) return;
        setHistory(hist);
        if (existing) {
          setStructureId(existing.id);
          setIsFrozen(Boolean(existing.isFrozen));
          setFrozenAt(existing.frozenAt || null);
          const mCtc = Number(existing.monthlyCTC) || 0;
          setAnnualCtc(mCtc > 0 ? String(round2(mCtc * 12)) : '');

          const savedByCode = new Map(
            (existing.components || []).map((c) => [String(c.payheadCode || c.description || c.name).toUpperCase(), c])
          );
          const merged: TeamSalaryRow[] = [];
          const seenCodes = new Set<string>();

          // First include configured Team-Salary payheads (pre-checked if in saved structure)
          for (const p of payheads) {
            const code = p.code.toUpperCase();
            seenCodes.add(code);
            const saved = savedByCode.get(code);
            if (saved) {
              const m = round2(Number(saved.amount) || 0);
              merged.push({
                code: p.code,
                name: p.name,
                type: p.type,
                formula: p.formula || saved.formula || '',
                selected: true,
                monthly: m,
                annual: round2(m * 12),
                manualInput: p.formula ? '' : String(m),
                calculated: true,
                calculating: false,
              });
            } else if (!existing.isFrozen) {
              merged.push({
                code: p.code,
                name: p.name,
                type: p.type,
                formula: p.formula || '',
                selected: false,
                monthly: 0,
                annual: 0,
                manualInput: '',
                calculated: false,
                calculating: false,
              });
            }
          }

          // Include any saved components whose payhead was later hidden or renamed
          for (const c of existing.components || []) {
            const code = String(c.payheadCode || c.description || c.name).toUpperCase();
            if (seenCodes.has(code)) continue;
            const m = round2(Number(c.amount) || 0);
            merged.push({
              code,
              name: c.name,
              type: c.type === 'DEDUCTION' ? 'DEDUCTION' : 'EARNING',
              formula: c.formula || '',
              selected: true,
              monthly: m,
              annual: round2(m * 12),
              manualInput: c.formula ? '' : String(m),
              calculated: true,
              calculating: false,
            });
          }

          const sortedMerged = sortTeamSalaryRows(merged);
          setRows(sortedMerged);
          const selectedSaved = sortedMerged.filter((r) => r.selected);
          if (selectedSaved.length > 0) {
            setCtcSummary(computeSummaryFromRows(selectedSaved, mCtc));
          }
        }
      })
      .finally(() => {
        if (mounted) setInitialLoading(false);
      });
    return () => { mounted = false; };
  }, [employeeId]);

  const loadComponents = async () => {
    setLoadingComponents(true);
    setNote(null);
    try {
      const payheads = await payrollService.listPayheads({ activeOnly: true, teamSalaryOnly: true });
      if (payheads.length === 0) {
        setNote('No salary components are enabled for Team-Salary. Enable "Show on Team-Salary section" under Configuration → Salary Components.');
        setRows([]);
        setCtcSummary(null);
        return;
      }
      setRows(
        sortTeamSalaryRows(
          payheads.map((p) => ({
            code: p.code,
            name: p.name,
            type: p.type,
            formula: p.formula || '',
            selected: false,
            monthly: 0,
            annual: 0,
            manualInput: '',
            calculated: false,
            calculating: false,
          }))
        )
      );
      setCtcSummary(null);
      toast.success(`Loaded ${payheads.length} salary component${payheads.length === 1 ? '' : 's'}. Select required components and calculate each row.`);
    } catch (err) {
      const msg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message || 'Could not load salary components.';
      setNote(msg);
    } finally {
      setLoadingComponents(false);
    }
  };

  const toggleRow = (code: string, checked: boolean) => {
    setRows((prev) =>
      prev.map((r) =>
        r.code === code
          ? {
              ...r,
              selected: checked,
              ...(checked ? {} : { monthly: 0, annual: 0, calculated: false }),
            }
          : r
      )
    );
    setCtcSummary(null);
  };

  const toggleAllRows = (checked: boolean) => {
    setRows((prev) =>
      prev.map((r) => ({
        ...r,
        selected: checked,
        ...(checked ? {} : { monthly: 0, annual: 0, calculated: false }),
      }))
    );
    setCtcSummary(null);
  };

  const updateManualInput = (code: string, val: string) => {
    setRows((prev) =>
      prev.map((r) => (r.code === code ? { ...r, manualInput: val, calculated: false } : r))
    );
    setCtcSummary(null);
  };

  const calculateRow = async (target: TeamSalaryRow) => {
    if (!target.selected) {
      toast.error(`Select "${target.name}" first before calculating.`);
      return;
    }
    setNote(null);
    setRows((prev) => prev.map((r) => (r.code === target.code ? { ...r, calculating: true } : r)));
    try {
      const currentValues: Record<string, number> = {};
      for (const r of rows) {
        if (r.selected && r.calculated && r.code !== target.code) {
          currentValues[r.code] = r.monthly;
        }
      }
      const manualAmount =
        !target.formula && target.manualInput.trim() !== '' && Number.isFinite(Number(target.manualInput))
          ? Number(target.manualInput)
          : null;

      const res = await payrollService.calculateSalaryRow({
        employeeId,
        monthlyCTC: monthlyCtcInput,
        code: target.code,
        currentValues,
        manualAmount,
      });

      const updatedRows = rows.map((r) =>
        r.code === target.code
          ? {
              ...r,
              monthly: res.monthly,
              annual: res.annual,
              manualInput: !r.formula ? String(res.monthly) : r.manualInput,
              calculated: true,
              calculating: false,
            }
          : r
      );

      // If an earning row changed, refresh any already-calculated GROSS-dependent rows (e.g. ESIC)
      let finalRows = updatedRows;
      if (target.type === 'EARNING') {
        const grossDependent = updatedRows.filter(
          (r) => r.selected && r.calculated && r.code !== target.code && /\bGROSS\b/i.test(r.formula || '')
        );
        if (grossDependent.length > 0) {
          const nextValues: Record<string, number> = {};
          for (const r of updatedRows) {
            if (r.selected && r.calculated) nextValues[r.code] = r.monthly;
          }
          for (const dep of grossDependent) {
            try {
              const depValues = { ...nextValues };
              delete depValues[dep.code];
              const depRes = await payrollService.calculateSalaryRow({
                employeeId,
                monthlyCTC: monthlyCtcInput,
                code: dep.code,
                currentValues: depValues,
                manualAmount: null,
              });
              nextValues[dep.code] = depRes.monthly;
              finalRows = finalRows.map((r) =>
                r.code === dep.code ? { ...r, monthly: depRes.monthly, annual: depRes.annual } : r
              );
            } catch {
              // keep existing value if dependent recalc fails
            }
          }
        }
      }

      setRows(finalRows);
      setCtcSummary(null);
    } catch (err) {
      const msg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message || `Could not calculate ${target.name}.`;
      setNote(msg);
      toast.error(msg);
      setRows((prev) => prev.map((r) => (r.code === target.code ? { ...r, calculating: false } : r)));
    }
  };

  const calculateCtc = () => {
    setNote(null);
    const selectedRows = rows.filter((r) => r.selected);
    if (selectedRows.length === 0) {
      toast.error('Select at least one salary component first.');
      return;
    }
    const uncalculated = selectedRows.filter((r) => !r.calculated);
    if (uncalculated.length > 0) {
      const names = uncalculated.map((r) => r.name).join(', ');
      const msg = `Click "Calculate" on each selected row first: ${names}.`;
      setNote(msg);
      toast.error(msg);
      return;
    }
    const hasEarning = selectedRows.some((r) => r.type === 'EARNING');
    if (!hasEarning) {
      toast.error('Select and calculate at least one Earning component.');
      return;
    }
    const summary = computeSummaryFromRows(selectedRows, monthlyCtcInput);
    setCtcSummary(summary);
    toast.success('Gross & Take-Home salary calculated.');
  };

  const saveAndFreeze = async () => {
    if (!ctcSummary) {
      toast.error('Click "Calculate CTC" before saving and freezing.');
      return;
    }
    const selectedRows = rows.filter((r) => r.selected && r.calculated);
    if (selectedRows.length === 0) {
      toast.error('No calculated components to save.');
      return;
    }
    const monthlyCtcToSave = monthlyCtcInput > 0 ? monthlyCtcInput : round2(ctcSummary.grossMonthly + ctcSummary.employerMonthly);
    if (monthlyCtcToSave <= 0) {
      toast.error('Enter a valid Annual CTC before saving.');
      return;
    }
    setSaving(true);
    setNote(null);
    try {
      const saved = await payrollService.saveAndFreezeSalaryStructure(employeeId, {
        monthlyCTC: monthlyCtcToSave,
        freeze: true,
        components: selectedRows.map((r) => ({
          code: r.code,
          name: r.name,
          type: r.type,
          formula: r.formula || null,
          monthly: r.monthly,
        })),
      });
      setStructureId(saved.id);
      setIsFrozen(true);
      setFrozenAt(saved.frozenAt || new Date().toISOString());
      setRows(sortTeamSalaryRows(selectedRows));
      payrollService.getSalaryHistory(employeeId).then(setHistory).catch(() => {});
      toast.success(`Salary structure saved and frozen for ${employeeName}.`);
    } catch (err) {
      const msg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message || 'Could not save and freeze the salary structure.';
      setNote(msg);
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  const enableModification = async () => {
    if (!structureId) return;
    setUnfreezing(true);
    setNote(null);
    try {
      await payrollService.unfreezeSalaryStructure(structureId);
      setIsFrozen(false);
      setFrozenAt(null);
      // Also bring in any other Team-Salary payheads (unchecked) so HR can add/remove components
      const payheads = await payrollService.listPayheads({ activeOnly: true, teamSalaryOnly: true }).catch(() => []);
      setRows((prev) => {
        const existingByCode = new Map(prev.map((r) => [r.code.toUpperCase(), r]));
        const next: TeamSalaryRow[] = [];
        const seen = new Set<string>();
        for (const p of payheads) {
          const code = p.code.toUpperCase();
          seen.add(code);
          const ex = existingByCode.get(code);
          next.push(
            ex || {
              code: p.code,
              name: p.name,
              type: p.type,
              formula: p.formula || '',
              selected: false,
              monthly: 0,
              annual: 0,
              manualInput: '',
              calculated: false,
              calculating: false,
            }
          );
        }
        for (const r of prev) {
          if (!seen.has(r.code.toUpperCase())) next.push(r);
        }
        return sortTeamSalaryRows(next);
      });
      toast.success('Salary structure enabled for modification.');
    } catch (err) {
      const msg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message || 'Could not enable modification.';
      setNote(msg);
      toast.error(msg);
    } finally {
      setUnfreezing(false);
    }
  };

  const allSelected = rows.length > 0 && rows.every((r) => r.selected);
  const selectedCount = rows.filter((r) => r.selected).length;
  const annualCtcDisplay = Number(annualCtc) > 0 ? round2(Number(annualCtc)) : 0;

  if (initialLoading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Spinner size="md" />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <Card
        title="Salary Structure"
        subtitle="Load salary components configured for Team-Salary, select the required rows, calculate each row, then run Calculate CTC and Save & Freeze."
      >
        {isFrozen && (
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3">
            <div className="flex items-center gap-2.5 text-[13px] text-amber-900">
              <Lock size={15} className="shrink-0 text-amber-600" />
              <span>
                <strong>Frozen</strong> — This salary structure is saved and locked
                {frozenAt ? ` (${new Date(frozenAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })})` : ''}.
                Enable modification to make changes.
              </span>
            </div>
            {canEdit && (
              <Button size="sm" variant="secondary" onClick={enableModification} isLoading={unfreezing}>
                <Unlock size={13} className="mr-1.5" /> Enable Modification
              </Button>
            )}
          </div>
        )}

        <div className="mb-5 flex flex-wrap items-end gap-6">
          <div>
            <label className="mb-1.5 block text-[12px] font-medium text-slate-600">CTC (annual) *</label>
            <input
              type="number"
              min="0"
              value={annualCtc}
              onChange={(e) => {
                setAnnualCtc(e.target.value);
                setCtcSummary(null);
              }}
              disabled={!editable}
              placeholder="e.g. 660000"
              className={`${fieldInputClass} w-44 text-right`}
            />
          </div>
          <div>
            <label className="mb-1.5 block text-[12px] font-medium text-slate-600">Monthly CTC</label>
            <div className="rounded-lg bg-slate-50 px-3.5 py-2 text-[13px] font-medium text-slate-700 ring-1 ring-inset ring-slate-200">
              {inr(monthlyCtcInput)}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button onClick={loadComponents} disabled={!editable} isLoading={loadingComponents}>
              <Download size={14} className="mr-1.5" /> Load
            </Button>
            {rows.length > 0 && editable && (
              <Button variant="secondary" onClick={calculateCtc} disabled={selectedCount === 0}>
                <Calculator size={14} className="mr-1.5" /> Calculate CTC
              </Button>
            )}
            {ctcSummary && editable && (
              <Button onClick={saveAndFreeze} isLoading={saving}>
                <Lock size={14} className="mr-1.5" /> Save & Freeze
              </Button>
            )}
          </div>
        </div>

        {note && <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-[13px] text-red-700">{note}</div>}

        {rows.length > 0 ? (
          <>
            <div className="overflow-x-auto rounded-lg border border-slate-100">
              <table className="w-full">
                <thead className="bg-slate-50/60 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                  <tr>
                    <th className="w-10 px-4 py-2.5">
                      <input
                        type="checkbox"
                        checked={allSelected}
                        disabled={!editable}
                        onChange={(e) => toggleAllRows(e.target.checked)}
                        className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                        title="Select all components"
                      />
                    </th>
                    <th className="px-4 py-2.5">Pay Component</th>
                    <th className="px-4 py-2.5">Formula</th>
                    <th className="px-4 py-2.5 text-right">Monthly</th>
                    <th className="px-4 py-2.5 text-right">Annual</th>
                    <th className="px-4 py-2.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {rows.map((r) => (
                    <tr key={r.code} className={`hover:bg-slate-50/60 ${!r.selected ? 'opacity-65' : ''}`}>
                      <td className="px-4 py-2.5">
                        <input
                          type="checkbox"
                          checked={r.selected}
                          disabled={!editable}
                          onChange={(e) => toggleRow(r.code, e.target.checked)}
                          className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                          title="Select component"
                        />
                      </td>
                      <td className="px-4 py-2.5 text-[13px] font-medium text-slate-900">
                        {r.name}
                        <span
                          className={`ml-2 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                            isEmployerContributionRow(r)
                              ? 'bg-indigo-50 text-indigo-700'
                              : r.type === 'EARNING'
                                ? 'bg-emerald-50 text-emerald-700'
                                : 'bg-red-50 text-red-700'
                          }`}
                        >
                          {isEmployerContributionRow(r) ? 'EMPLOYER' : r.type}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[12px] text-slate-500">{r.formula || 'Fixed / Statutory'}</td>
                      <td className="px-4 py-2.5 text-right text-[13px] text-slate-700">
                        {!r.formula && r.selected && editable ? (
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            value={r.manualInput}
                            onChange={(e) => updateManualInput(r.code, e.target.value)}
                            placeholder="Auto / Fixed"
                            className="w-28 rounded-md border border-slate-300 bg-white px-2 py-1 text-right text-[13px] text-slate-900 outline-none focus:border-cyan-500 focus:ring-1 focus:ring-cyan-500"
                          />
                        ) : (
                          inr(r.monthly)
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-right text-[13px] text-slate-700">{inr(r.annual)}</td>
                      <td className="px-4 py-2.5 text-right">
                        <Button
                          size="sm"
                          variant={r.calculated ? 'secondary' : 'primary'}
                          disabled={!editable || !r.selected || r.calculating}
                          isLoading={r.calculating}
                          onClick={() => void calculateRow(r)}
                        >
                          <RefreshCw size={12} className={r.calculating ? 'animate-spin' : 'mr-1'} />
                          {r.calculated ? 'Recalculate' : 'Calculate'}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
                {ctcSummary && (
                  <tfoot className="bg-slate-50 text-[13px]">
                    <tr>
                      <td className="px-4 py-2.5" colSpan={3}>
                        <span className="font-semibold text-slate-700">
                          Gross {inr(ctcSummary.grossMonthly)}/m · Deductions {inr(ctcSummary.deductionsMonthly)}/m
                          {ctcSummary.employerMonthly > 0 && ` · Company Contribution ${inr(ctcSummary.employerMonthly)}/m`}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-right font-bold text-slate-900">{inr(ctcSummary.takeHomeMonthly)}</td>
                      <td className="px-4 py-2.5 text-right font-bold text-slate-900">{inr(ctcSummary.takeHomeAnnual)}</td>
                      <td className="px-4 py-2.5" />
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>

            {ctcSummary && (
              <div className="mt-4 grid grid-cols-2 gap-4 rounded-xl border border-slate-200/80 bg-slate-50/70 p-4 sm:grid-cols-4">
                <div>
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Monthly / Annual CTC</p>
                  <p className="mt-0.5 text-[15px] font-bold text-slate-900">
                    {inr(monthlyCtcInput)} / {inr(annualCtcDisplay)}
                  </p>
                  <p className="mt-0.5 text-[11px] text-slate-400">Includes company &amp; employee contributions</p>
                </div>
                <div>
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Gross Salary (M / A)</p>
                  <p className="mt-0.5 text-[15px] font-bold text-slate-900">
                    {inr(ctcSummary.grossMonthly)} / {inr(ctcSummary.grossAnnual)}
                  </p>
                </div>
                <div>
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Take-Home Salary (M / A)</p>
                  <p className="mt-0.5 text-[15px] font-bold text-emerald-700">
                    {inr(ctcSummary.takeHomeMonthly)} / {inr(ctcSummary.takeHomeAnnual)}
                  </p>
                </div>
                <div>
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">All Deductions</p>
                  <p className="mt-0.5 text-[14px] font-bold text-red-600">
                    {inr(ctcSummary.totalAllDeductionsMonthly)}/m
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Employee: {inr(ctcSummary.deductionsMonthly)} · Company: {inr(ctcSummary.employerMonthly)}
                  </p>
                </div>
              </div>
            )}

            <p className="mt-3 text-[12px] text-slate-400">
              Select the required components, click <span className="font-medium text-slate-600">Calculate</span> on each row, then click{' '}
              <span className="font-medium text-slate-600">Calculate CTC</span> to review Monthly/Annual CTC before{' '}
              <span className="font-medium text-slate-600">Save &amp; Freeze</span>. Manage which components appear here under{' '}
              <span className="font-medium text-slate-600">Configuration → Salary Components</span>.
            </p>
          </>
        ) : (
          <p className="py-8 text-center text-[13px] text-slate-400">
            Enter the annual CTC and click <strong>Load</strong> to load the salary components enabled for Team-Salary.
          </p>
        )}
      </Card>

      {history.length > 0 && (
        <Card
          title={`Salary Milestones & Revision History (${history.length})`}
          subtitle="Previous structures are preserved automatically whenever a new salary is saved and frozen."
        >
          <div className="divide-y divide-slate-100">
            {history.map((item, idx) => {
              const mCtc = round2(Number(item.monthlyCTC) || 0);
              const aCtc = round2(mCtc * 12);
              const isExpanded = expandedHistoryId === String(item.id);
              return (
                <div key={item.id} className="py-3 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                          item.isActive ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        {item.isActive ? 'Current' : `Milestone #${history.length - idx}`}
                      </span>
                      <span className="text-[13px] font-semibold text-slate-900">
                        {inr(mCtc)}/m · {inr(aCtc)}/yr
                      </span>
                      <span className="text-[12px] text-slate-500">
                        {formatDate(item.effectiveFrom)} → {item.effectiveTo ? formatDate(item.effectiveTo) : 'Present'}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setExpandedHistoryId(isExpanded ? null : String(item.id))}
                      className="text-xs font-medium text-cyan-600 hover:text-cyan-700"
                    >
                      {isExpanded ? 'Hide components' : `View components (${item.components.length})`}
                    </button>
                  </div>
                  {isExpanded && (
                    <div className="mt-2.5 grid gap-1.5 rounded-lg border border-slate-100 bg-slate-50/70 p-3 sm:grid-cols-2 lg:grid-cols-3">
                      {item.components.map((c) => (
                        <div key={c.id} className="flex items-center justify-between text-[12px] text-slate-700">
                          <span>
                            {c.name}{' '}
                            <span className="text-[10px] text-slate-400">({c.type})</span>
                          </span>
                          <span className="font-medium text-slate-900">{inr(Number(c.amount) || 0)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </Card>
      )}
    </div>
  );
}

/* ============================ 5 · DOCUMENTS ============================ */

const DOC_SLOTS: { kind: EmployeeDocKind; label: string; hint?: string }[] = [
  { kind: 'AADHAAR', label: 'Aadhar' },
  { kind: 'PAN', label: 'PAN' },
  { kind: 'ADDRESS_PROOF', label: 'Address Proof' },
  { kind: 'BANK_DETAILS', label: 'Bank Details (Cancelled Cheque)' },
  { kind: 'OTHER_1', label: 'Other Document 1' },
  { kind: 'OTHER_2', label: 'Other Document 2' },
];

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Could not read the file.'));
    reader.readAsDataURL(file);
  });
}

function DocumentsTab({ employeeId, canEdit }: { employeeId: string; canEdit: boolean }) {
  const [docs, setDocs] = useState<Record<string, EmployeeDocumentMeta>>({});
  const [uploading, setUploading] = useState<string | null>(null);
  const [inputs, setInputs] = useState<Record<string, HTMLInputElement | null>>({});

  const load = useCallback(async () => {
    try {
      const rows = await payrollService.listEmployeeDocuments(employeeId);
      const map: Record<string, EmployeeDocumentMeta> = {};
      rows.forEach((r) => { map[r.kind] = r; });
      setDocs(map);
    } catch {
      // Missing/failed: leave empty so the slots still render.
    }
  }, [employeeId]);

  useEffect(() => { load(); }, [load]);

  const handleFile = async (kind: EmployeeDocKind, file: File) => {
    if (!canEdit) return;
    if (file.size > 1024 * 1024) {
      toast.error('File is larger than 1 MB. Compress it or pick a smaller one.');
      return;
    }
    if (!/^(image\/(jpeg|png|webp)|application\/pdf)$/.test(file.type)) {
      toast.error('Only JPG, PNG, WEBP or PDF files are allowed.');
      return;
    }
    setUploading(kind);
    try {
      const dataUrl = await fileToDataUrl(file);
      await payrollService.uploadEmployeeDocument(employeeId, kind, dataUrl, file.name);
      toast.success(`${kind} document uploaded.`);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setUploading(null);
    }
  };

  const openDoc = async (kind: EmployeeDocKind) => {
    try {
      const doc = await payrollService.getEmployeeDocument(employeeId, kind);
      if (!doc) {
        toast.error('Document not found.');
        return;
      }
      const w = window.open('', '_blank');
      if (!w) return;
      if (doc.mimeType.startsWith('image/')) {
        w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${kind} — ${employeeId}</title></head><body style="margin:0;background:#f8fafc;display:grid;place-items:center;min-height:100vh"><img src="${doc.dataUrl}" style="max-width:95vw;max-height:95vh;box-shadow:0 8px 40px rgba(15,23,42,0.15)"></body></html>`);
      } else {
        w.location.href = doc.dataUrl;
      }
    } catch {
      toast.error('Could not open the document.');
    }
  };

  const removeDoc = async (kind: EmployeeDocKind) => {
    if (!canEdit) return;
    try {
      await payrollService.removeEmployeeDocument(employeeId, kind);
      toast.success(`${kind} document removed.`);
      await load();
    } catch {
      toast.error('Could not remove the document.');
    }
  };

  return (
    <Card title="Employee Documents" subtitle="Optional uploads — Aadhar, PAN, address proof, cancelled cheque and two free slots. Not mandatory.">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {DOC_SLOTS.map((slot) => {
          const meta = docs[slot.kind];
          const inputRef = (el: HTMLInputElement | null) => setInputs((p) => ({ ...p, [slot.kind]: el }));
          return (
            <div key={slot.kind} className="rounded-xl border border-slate-100 p-4">
              <div className="flex items-center justify-between gap-3">
                <p className="text-[13px] font-semibold text-slate-800">{slot.label}</p>
                {meta ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 ring-1 ring-inset ring-emerald-200">
                    <Check size={11} /> {meta.fileName || 'Uploaded'}
                  </span>
                ) : (
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-400">Not uploaded</span>
                )}
              </div>
              <input
                ref={inputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp,application/pdf"
                className="hidden"
                onChange={(e) => { const f = e.target.files?.[0]; if (f) void handleFile(slot.kind, f); e.target.value = ''; }}
              />
              <div className="mt-3 flex items-center gap-2">
                {canEdit && (
                  <Button size="sm" variant="secondary" disabled={uploading === slot.kind}
                    onClick={() => inputs[slot.kind]?.click()}>
                    <Upload size={13} className="mr-1.5" /> {meta ? 'Replace' : 'Upload'}
                  </Button>
                )}
                {meta && canEdit && (
                  <Button size="sm" variant="ghost" onClick={() => void removeDoc(slot.kind)}>
                    <Trash2 size={13} className="mr-1.5" /> Remove
                  </Button>
                )}
                {meta && (
                  <Button size="sm" variant="ghost" onClick={() => void openDoc(slot.kind)}>
                    <LinkIcon size={13} className="mr-1.5" /> View
                  </Button>
                )}
                {uploading === slot.kind && <Loader2 size={14} className="animate-spin text-slate-400" />}
              </div>
            </div>
          );
        })}
      </div>
      {!canEdit && <p className="mt-4 text-[12px] text-slate-400">You can view uploaded documents; only HR Admin / Super Admin can upload or remove them.</p>}
    </Card>
  );
}
