import { useCallback, useEffect, useState } from 'react';
import { Download, FileSpreadsheet, FileText, Sparkles } from 'lucide-react';
import DashboardShell from '../../components/layout/DashboardShell';
import Header from '../../components/layout/Header';
import { useAuth } from '../../contexts/AuthContext';
import {
  payrollService,
  PayrollRecordItem,
  PayslipItem,
} from '../../services/payroll.service';
import toast from 'react-hot-toast';

export default function HrPayslipsPage() {
  const { user, logout } = useAuth();
  const now = new Date();
  const [records, setRecords] = useState<PayrollRecordItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [generatingId, setGeneratingId] = useState<string | null>(null);
  const [bulkGenerating, setBulkGenerating] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);
  const [monthFilter, setMonthFilter] = useState(String(now.getMonth() + 1));
  const [yearFilter, setYearFilter] = useState(String(now.getFullYear()));
  const [payslipByRecord, setPayslipByRecord] = useState<Record<string, PayslipItem>>({});

  const loadData = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    const params = {
      month: monthFilter ? Number(monthFilter) : undefined,
      year: yearFilter ? Number(yearFilter) : undefined,
    };
    try {
      const [payrollRes, payslips] = await Promise.all([
        payrollService.listPayrolls(params),
        payrollService.listPayslips(params).catch(() => []),
      ]);
      setRecords(payrollRes.payrolls);
      const map: Record<string, PayslipItem> = {};
      for (const p of payslips) {
        map[String(p.payrollRecordId)] = p;
      }
      setPayslipByRecord(map);
    } catch {
      setError('Could not load payroll records.');
    } finally {
      setIsLoading(false);
    }
  }, [monthFilter, yearFilter]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const displayName = user?.profile?.firstName && user?.profile?.lastName
    ? `${user.profile.firstName} ${user.profile.lastName}`
    : user?.email || 'HR Admin';

  const handleGenerate = async (record: PayrollRecordItem) => {
    setGeneratingId(record.id);
    try {
      const payslip = await payrollService.generatePayslip(record.id);
      setPayslipByRecord((current) => ({ ...current, [String(record.id)]: payslip }));
      toast.success(`Payslip generated for ${record.month}/${record.year}.`);
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message;
      toast.error(message || 'Could not generate the payslip.');
    } finally {
      setGeneratingId(null);
    }
  };

  const handleBulkGenerate = async () => {
    if (!monthFilter || !yearFilter) {
      toast.error('Select both Month and Year first.');
      return;
    }
    setBulkGenerating(true);
    try {
      const res = await payrollService.bulkGeneratePayslips(Number(monthFilter), Number(yearFilter));
      toast.success(`Generated ${res.generated} payslip${res.generated === 1 ? '' : 's'} (${res.skipped} already existed).`);
      await loadData();
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message;
      toast.error(message || 'Bulk payslip generation failed.');
    } finally {
      setBulkGenerating(false);
    }
  };

  const handleExport = async (kind: 'bank' | 'pf' | 'esic') => {
    if (!monthFilter || !yearFilter) {
      toast.error('Select both Month and Year first.');
      return;
    }
    setExporting(kind);
    try {
      const m = Number(monthFilter);
      const y = Number(yearFilter);
      if (kind === 'bank') await payrollService.downloadBankTransferSheet(m, y);
      else if (kind === 'pf') await payrollService.downloadPfEcr(m, y);
      else await payrollService.downloadEsicChallan(m, y);
      toast.success('Export downloaded.');
    } catch {
      toast.error('Could not download export.');
    } finally {
      setExporting(null);
    }
  };

  const download = async (payslip: PayslipItem) => {
    try {
      const code = payslip.employeeCode || payslip.employeeId;
      await payrollService.downloadPayslipPDF(payslip.id, `Payslip-${code}-${payslip.month}-${payslip.year}.pdf`);
      toast.success('Payslip downloaded.');
    } catch {
      toast.error('Could not download the payslip.');
    }
  };

  return (
    <DashboardShell role={user?.role || 'HR_ADMIN'} userName={displayName} userEmail={user?.email || ''} onLogout={logout}>
      <Header title="Payslips & Statutory Exports" subtitle="Generate salary slips and download Bank Transfer, PF ECR & ESIC Challan sheets" />
      <div className="p-6 max-w-6xl space-y-5">
        {error && <p className="rounded-lg bg-red-50 px-3.5 py-2.5 text-[13px] text-red-700 ring-1 ring-inset ring-red-600/10">{error}</p>}

        <div className="flex flex-wrap items-end justify-between gap-4 rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label className="mb-1 block text-[12px] font-medium text-slate-600" htmlFor="month">Month</label>
              <input
                id="month"
                className="w-24 rounded-lg border border-slate-300 px-3 py-2 text-sm"
                type="number"
                min={1}
                max={12}
                value={monthFilter}
                onChange={(e) => setMonthFilter(e.target.value)}
              />
            </div>
            <div>
              <label className="mb-1 block text-[12px] font-medium text-slate-600" htmlFor="year">Year</label>
              <input
                id="year"
                className="w-28 rounded-lg border border-slate-300 px-3 py-2 text-sm"
                type="number"
                min={2000}
                max={2100}
                value={yearFilter}
                onChange={(e) => setYearFilter(e.target.value)}
              />
            </div>
            {(monthFilter || yearFilter) && (
              <button
                onClick={() => { setMonthFilter(''); setYearFilter(''); }}
                className="rounded-lg border border-slate-300 px-3 py-2 text-[13px] text-slate-600 hover:bg-slate-50"
              >
                All Periods
              </button>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              onClick={() => void handleBulkGenerate()}
              disabled={bulkGenerating || !monthFilter || !yearFilter}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-[12px] font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              <Sparkles size={14} /> {bulkGenerating ? 'Generating…' : 'Generate All Payslips'}
            </button>
            <button
              onClick={() => void handleExport('bank')}
              disabled={exporting !== null || !monthFilter || !yearFilter}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-[12px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <FileSpreadsheet size={14} className="text-emerald-600" /> {exporting === 'bank' ? 'Exporting…' : 'Bank Transfer CSV'}
            </button>
            <button
              onClick={() => void handleExport('pf')}
              disabled={exporting !== null || !monthFilter || !yearFilter}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-[12px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <Download size={14} className="text-cyan-600" /> {exporting === 'pf' ? 'Exporting…' : 'PF ECR CSV'}
            </button>
            <button
              onClick={() => void handleExport('esic')}
              disabled={exporting !== null || !monthFilter || !yearFilter}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-[12px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <Download size={14} className="text-indigo-600" /> {exporting === 'esic' ? 'Exporting…' : 'ESIC Challan CSV'}
            </button>
          </div>
        </div>

        {isLoading ? (
          <p className="text-[13px] text-slate-500">Loading payroll records…</p>
        ) : records.length === 0 ? (
          <p className="rounded-xl border border-slate-200 bg-white p-8 text-center text-[13px] text-slate-500">No payroll records for this period.</p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3">Employee</th>
                  <th className="px-4 py-3">Period</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Net Pay</th>
                  <th className="px-4 py-3 text-right">Payslip</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {records.map((record) => {
                  const payslip = payslipByRecord[String(record.id)];
                  const canGenerate = ['APPROVED', 'LOCKED', 'PAID'].includes(record.status);
                  return (
                    <tr key={record.id} className="hover:bg-slate-50/60">
                      <td className="px-4 py-3">
                        <span className="font-medium text-slate-900">
                          {payslip?.employeeName || `Employee #${record.employeeId}`}
                        </span>
                        {payslip?.employeeCode && (
                          <span className="ml-2 font-mono text-xs text-slate-400">{payslip.employeeCode}</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-slate-700">{record.month}/{record.year}</td>
                      <td className="px-4 py-3">
                        <span className="rounded-full bg-blue-50 px-2.5 py-0.5 text-[11px] font-medium text-blue-700">
                          {record.status.replace('_', ' ')}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right font-semibold text-slate-900">
                        ₹{Number(record.netPay || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                      </td>
                      <td className="px-4 py-3 text-right">
                        {payslip ? (
                          <button
                            onClick={() => void download(payslip)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            <FileText size={13} className="text-cyan-600" /> Download PDF
                          </button>
                        ) : canGenerate ? (
                          <button
                            onClick={() => void handleGenerate(record)}
                            disabled={generatingId === record.id}
                            className="rounded-lg bg-cyan-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-cyan-700 disabled:opacity-50"
                          >
                            {generatingId === record.id ? 'Generating…' : 'Generate Payslip'}
                          </button>
                        ) : (
                          <span className="text-xs text-slate-400">Awaiting approval</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </DashboardShell>
  );
}
