import { useState, useEffect } from 'react';
import DashboardShell from '../../components/layout/DashboardShell';
import Header from '../../components/layout/Header';
import { useAuth } from '../../contexts/AuthContext';
import { payrollService, PayslipItem } from '../../services/payroll.service';
import toast from 'react-hot-toast';

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export default function EmployeePayslipsPage() {
  const { user, logout } = useAuth();
  const [payslips, setPayslips] = useState<PayslipItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedPayslip, setSelectedPayslip] = useState<PayslipItem | null>(null);
  const [filterMonth, setFilterMonth] = useState<number | ''>('');
  const [filterYear, setFilterYear] = useState<number | ''>('');
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const currentYear = new Date().getFullYear();

  const formatCurrency = (val: string) => {
    if (!val) return '—';
    const num = parseFloat(val);
    if (isNaN(num)) return val;
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(num);
  };

  const fetchPayslips = async () => {
    setLoading(true);
    try {
      if (filterMonth && filterYear) {
        try {
          const payslip = await payrollService.getMyPayslip(filterMonth, filterYear);
          setPayslips([payslip]);
          return;
        } catch {
          setPayslips([]);
          return;
        }
      }
      const result = await payrollService.listMyPayslips();
      setPayslips(result.payslips);
    } catch {
      toast.error('Failed to load payslips.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchPayslips();
  }, []);

  const handleFilter = () => {
    if (!filterMonth || !filterYear) {
      toast.error('Please select both month and year.');
      return;
    }
    fetchPayslips();
  };

  const clearFilter = () => {
    setFilterMonth('');
    setFilterYear('');
    fetchPayslips();
  };

  const downloadPayslip = async (payslip: PayslipItem) => {
    if (downloadingId) return;
    setDownloadingId(payslip.id);
    try {
      const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const employeeId = payslip.payroll?.employeeId || String(payslip.id).slice(0, 8);
      const filename = `Payslip-${employeeId}-${monthNames[(payslip.month ?? 1) - 1]}-${payslip.year}.pdf`;
      await payrollService.downloadPayslipPDF(payslip.id, filename);
      toast.success('Payslip downloaded successfully.');
    } catch {
      // error toast shown in service
    } finally {
      setDownloadingId(null);
    }
  };

  const renderPayrollDetails = (payslip: PayslipItem) => {
    const payroll = payslip.payroll;
    if (!payroll) return null;
    const earnings = payroll.components.filter((c) => c.type === 'EARNING');
    const deductions = payroll.components.filter((c) => c.type === 'DEDUCTION');
    const info = payslip.employeeInfo;
    return (
      <div>
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Earnings */}
          <div className="lg:col-span-4 border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-2.5 bg-white border-b border-slate-200 text-[13px] font-medium text-slate-700">
              Earnings
            </div>
            <div className="divide-y divide-slate-100">
              {earnings.length === 0 ? (
                <div className="px-4 py-3 text-[12px] text-slate-400">No earnings</div>
              ) : (
                earnings.map((comp) => (
                  <div key={comp.id} className="px-4 py-2.5 flex items-center justify-between gap-2 text-[13px]">
                    <span className="text-slate-700">{comp.name}</span>
                    <span className="text-slate-900 font-medium tabular-nums">{formatCurrency(comp.amount)}</span>
                  </div>
                ))
              )}
              <div className="px-4 py-2.5 bg-slate-50 flex items-center justify-between gap-2 text-[13px] font-semibold">
                <span className="text-slate-800">Gross Earning</span>
                <span className="text-slate-900 tabular-nums">{formatCurrency(payroll.grossEarnings)}</span>
              </div>
            </div>
          </div>

          {/* Deductions */}
          <div className="lg:col-span-4 border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-2.5 bg-white border-b border-slate-200 text-[13px] font-medium text-slate-700">
              Deductions
            </div>
            <div className="divide-y divide-slate-100">
              {deductions.length === 0 ? (
                <div className="px-4 py-3 text-[12px] text-slate-400">No deductions</div>
              ) : (
                deductions.map((comp) => (
                  <div key={comp.id} className="px-4 py-2.5 flex items-center justify-between gap-2 text-[13px]">
                    <span className="text-slate-700">{comp.name}</span>
                    <span className="text-slate-900 font-medium tabular-nums">{formatCurrency(comp.amount)}</span>
                  </div>
                ))
              )}
              <div className="px-4 py-2.5 bg-slate-50 flex items-center justify-between gap-2 text-[13px] font-semibold">
                <span className="text-slate-800">Gross Deductions</span>
                <span className="text-slate-900 tabular-nums">{formatCurrency(payroll.totalDeductions)}</span>
              </div>
            </div>
          </div>

          {/* Other Information */}
          <div className="lg:col-span-4 bg-slate-50 border border-slate-200 rounded-lg p-4">
            <h4 className="text-[14px] font-medium text-slate-800 mb-3">Other Information</h4>
            <div className="space-y-3">
              <div>
                <p className="text-[13px] font-medium text-slate-900">{info?.bankName || '—'}</p>
                <p className="text-[10px] uppercase tracking-wider text-slate-500">BANK NAME</p>
              </div>
              <div>
                <p className="text-[13px] font-medium text-slate-900 tabular-nums">{info?.accountNumber || '—'}</p>
                <p className="text-[10px] uppercase tracking-wider text-slate-500">A/C #</p>
              </div>
              {info?.workLocation && (
                <div>
                  <p className="text-[13px] font-medium text-slate-900">{info.workLocation}</p>
                  <p className="text-[10px] uppercase tracking-wider text-slate-500">WORK LOCATION</p>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Take home banner */}
        <div className="mt-5 bg-slate-50 border border-slate-200 rounded-lg py-3 px-4 flex items-center justify-center gap-6">
          <span className="text-[13px] text-slate-600">Take home</span>
          <span className="text-[15px] font-bold text-slate-900 tabular-nums">{formatCurrency(payroll.netPay)}</span>
        </div>
      </div>
    );
  };

  const DownloadButton = ({ payslip }: { payslip: PayslipItem }) => {
    const isApproved = ['APPROVED', 'LOCKED', 'PAID'].includes(payslip.payroll?.status || '');
    const isDownloading = downloadingId === payslip.id;

    // The current month's payroll is still in progress, so its payslip is
    // not downloadable yet — the last 6 completed months remain available.
    const now = new Date();
    const isCurrentMonth = payslip.month === now.getMonth() + 1 && payslip.year === now.getFullYear();
    if (isCurrentMonth) {
      return (
        <button
          disabled
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[13px] font-medium rounded-md bg-slate-100 text-slate-400 cursor-not-allowed"
          title="The current month's payslip is not available yet — try last month once payroll is processed."
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
          </svg>
          Current Month
        </button>
      );
    }

    if (!isApproved) {
      return (
        <button
          disabled
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[13px] font-medium rounded-md bg-slate-100 text-slate-400 cursor-not-allowed"
          title="Payslip not yet approved"
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
          </svg>
          PDF Unavailable
        </button>
      );
    }

    return (
      <button
        onClick={() => downloadPayslip(payslip)}
        disabled={isDownloading}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[13px] font-medium rounded-md bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
      >
        {isDownloading ? (
          <>
            <svg className="animate-spin h-4 w-4" fill="none" viewBox="0 0 24 24">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
            </svg>
            Downloading...
          </>
        ) : (
          <>
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
            </svg>
            Download PDF
          </>
        )}
      </button>
    );
  };

  return (
    <DashboardShell
      role="EMPLOYEE"
      userName={(user?.profile?.firstName && user?.profile?.lastName)
        ? `${user.profile.firstName} ${user.profile.lastName}`
        : user?.email || 'Employee'}
      userEmail={user?.email || ''}
      onLogout={logout}
    >
      <Header title="My Payslips" subtitle="View and download your approved payslips" />
      <div className="p-6 max-w-5xl">
        {/* Filter */}
        <div className="bg-white rounded-xl border border-slate-200 p-4 mb-6">
          <div className="flex items-center gap-3 flex-wrap">
            <div>
              <label className="block text-[12px] font-medium text-slate-500 mb-1">Month</label>
              <select
                value={filterMonth || ''}
                onChange={(e) => setFilterMonth(e.target.value ? parseInt(e.target.value) : '')}
                className="px-3 py-2 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500"
              >
                <option value="">All</option>
                {MONTH_NAMES.map((m, i) => (
                  <option key={m} value={i + 1}>{m}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[12px] font-medium text-slate-500 mb-1">Year</label>
              <select
                value={filterYear || ''}
                onChange={(e) => setFilterYear(e.target.value ? parseInt(e.target.value) : '')}
                className="px-3 py-2 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500"
              >
                <option value="">All</option>
                {[currentYear, currentYear - 1, currentYear - 2].map((y) => (
                  <option key={y} value={y}>{y}</option>
                ))}
              </select>
            </div>
            <div className="flex items-end gap-2 pt-4">
              <button
                onClick={handleFilter}
                className="px-4 py-2 bg-cyan-600 text-white text-[13px] rounded-lg hover:bg-cyan-700"
              >
                Filter
              </button>
              <button
                onClick={clearFilter}
                className="px-4 py-2 text-[13px] text-slate-600 hover:text-slate-800"
              >
                Clear
              </button>
            </div>
          </div>
        </div>

        {/* Payslips */}
        <div className="bg-white rounded-xl border border-slate-200">
          <div className="px-6 py-4 border-b border-slate-200">
            <h3 className="text-[15px] font-semibold text-slate-900">Approved Payslips</h3>
          </div>
          {loading ? (
            <div className="p-8 text-center text-slate-500">Loading...</div>
          ) : payslips.length === 0 ? (
            <div className="p-6">
              <div className="text-center">
                <div className="text-4xl mb-2">📄</div>
                <p className="text-[13px] font-medium text-slate-700">No payslips available</p>
                <p className="text-xs text-slate-500 mt-1">
                  Approved payslips will appear here once payroll is processed.
                </p>
              </div>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead className="bg-slate-50">
                  <tr>
                    <th className="px-6 py-3 text-left text-[12px] font-medium text-slate-500 uppercase">Period</th>
                    <th className="px-6 py-3 text-right text-[12px] font-medium text-slate-500 uppercase">Gross</th>
                    <th className="px-6 py-3 text-right text-[12px] font-medium text-slate-500 uppercase">Deductions</th>
                    <th className="px-6 py-3 text-right text-[12px] font-medium text-slate-500 uppercase">Net Pay</th>
                    <th className="px-6 py-3 text-left text-[12px] font-medium text-slate-500 uppercase">Generated</th>
                    <th className="px-6 py-3 text-right text-[12px] font-medium text-slate-500 uppercase">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {payslips.map((payslip) => {
                    const payroll = payslip.payroll;
                    if (!payroll) return null;
                    return (
                      <tr key={payslip.id} className="hover:bg-slate-50">
                        <td className="px-6 py-4 text-[13px] text-slate-900 font-medium">
                          {MONTH_NAMES[payslip.month - 1]} {payslip.year}
                        </td>
                        <td className="px-6 py-4 text-[13px] text-slate-600 text-right">{formatCurrency(payroll.grossEarnings)}</td>
                        <td className="px-6 py-4 text-[13px] text-slate-600 text-right">{formatCurrency(payroll.totalDeductions)}</td>
                        <td className="px-6 py-4 text-[13px] font-medium text-slate-900 text-right">{formatCurrency(payroll.netPay)}</td>
                        <td className="px-6 py-4 text-xs text-slate-500">
                          {new Date(payslip.generatedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}
                        </td>
                        <td className="px-6 py-4">
                          <div className="flex items-center justify-end gap-2">
                            <button
                              onClick={() => setSelectedPayslip(payslip)}
                              className="text-xs text-cyan-600 hover:text-cyan-700"
                            >
                              View
                            </button>
                            <DownloadButton payslip={payslip} />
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
      </div>

      {/* Payslip Quick View Modal */}
      {selectedPayslip && selectedPayslip.payroll && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl shadow-xl max-w-4xl w-full max-h-[90vh] overflow-y-auto">
            <div className="px-4 py-4 sm:px-6 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-[16px] font-semibold text-slate-900">
                  {MONTH_NAMES[selectedPayslip.month - 1]} Payslip - Quick view
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  {selectedPayslip.year} · Generated {new Date(selectedPayslip.generatedAt).toLocaleDateString('en-IN')}
                </p>
              </div>
              <div className="flex items-center gap-3">
                <DownloadButton payslip={selectedPayslip} />
                <button onClick={() => setSelectedPayslip(null)} className="text-slate-400 hover:text-slate-600">
                  <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
            </div>
            <div className="p-6">
              {renderPayrollDetails(selectedPayslip)}
            </div>
          </div>
        </div>
      )}
    </DashboardShell>
  );
}
