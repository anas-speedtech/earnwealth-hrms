import { useState, useEffect, useMemo } from 'react';
import DashboardShell from '../../components/layout/DashboardShell';
import Header from '../../components/layout/Header';
import { useAuth } from '../../contexts/AuthContext';
import { wfhService, WFHRequest } from '../../services/wfh.service';
import { holidayService, Holiday } from '../../services/holiday.service';
import { compoffService } from '../../services/compoff.service';
import toast from 'react-hot-toast';

// WFH windows: future dates only, up to 3 months ahead (enforced server-side
// too — these just keep the picker honest).
function addMonths(key: string, months: number): string {
  const [y, m, d] = key.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + months, d));
  return dt.toISOString().slice(0, 10);
}

export default function EmployeeWFHPage() {
  const { user, logout } = useAuth();
  const [requests, setRequests] = useState<WFHRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [formData, setFormData] = useState({ requestDate: '', endDate: '', reason: '', isHalfDay: false });
  const [submitting, setSubmitting] = useState(false);
  const [holidays, setHolidays] = useState<Holiday[]>([]);
  const [compOffAvailable, setCompOffAvailable] = useState<number | null>(null);

  // Today and future dates only (past days blocked), up to 3 months ahead.
  const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
  const todayKey = istNow.toISOString().slice(0, 10);
  const maxSelectable = addMonths(todayKey, 3);

  const fetchRequests = async () => {
    try {
      const result = await wfhService.listMy();
      setRequests(result.requests);
    } catch {
      // silently ignore
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchRequests();
    // Week-off / holiday detection for the comp-off note, plus the current
    // comp-off credit balance so the note can say how many days are on hand.
    holidayService.list().then(setHolidays).catch(() => {});
    compoffService.getMyBalance().then((b) => setCompOffAvailable(b.available)).catch(() => {});
  }, []);

  const effectiveEndDate = formData.endDate || formData.requestDate;
  const isSingleDay = Boolean(formData.requestDate && (!effectiveEndDate || effectiveEndDate === formData.requestDate));

  const numberOfDays = useMemo(() => {
    if (!formData.requestDate) return 0;
    const end = effectiveEndDate || formData.requestDate;
    if (end < formData.requestDate) return 0;
    const startMs = new Date(`${formData.requestDate}T00:00:00Z`).getTime();
    const endMs = new Date(`${end}T00:00:00Z`).getTime();
    const days = Math.round((endMs - startMs) / (24 * 3600 * 1000)) + 1;
    if (days === 1 && formData.isHalfDay) return 0.5;
    return days;
  }, [formData.requestDate, effectiveEndDate, formData.isHalfDay]);

  // What day-class is the picked WFH range: whether any day is a weekend or holiday.
  const dayInfo = useMemo(() => {
    if (!formData.requestDate) return null;
    const end = effectiveEndDate || formData.requestDate;
    if (end < formData.requestDate) return null;
    let hasWeekend = false;
    let firstHoliday: Holiday | undefined;
    const cur = new Date(`${formData.requestDate}T00:00:00Z`);
    const endDt = new Date(`${end}T00:00:00Z`);
    let guard = 0;
    while (cur <= endDt && guard < 32) {
      const key = cur.toISOString().slice(0, 10);
      const dow = cur.getUTCDay();
      if (dow === 0 || dow === 6) hasWeekend = true;
      if (!firstHoliday) {
        firstHoliday = holidays.find((h) => h.date.slice(0, 10) === key);
      }
      cur.setUTCDate(cur.getUTCDate() + 1);
      guard += 1;
    }
    return {
      isWeekend: hasWeekend,
      holiday: firstHoliday,
    };
  }, [formData.requestDate, effectiveEndDate, holidays]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formData.requestDate || !formData.reason) {
      toast.error('Please fill in all fields.');
      return;
    }
    const end = effectiveEndDate || formData.requestDate;
    if (formData.requestDate < todayKey) {
      toast.error('WFH can only be applied for today or future dates (past days are not allowed).');
      return;
    }
    if (end < formData.requestDate) {
      toast.error('To Date cannot be before From Date.');
      return;
    }
    if (end > maxSelectable) {
      toast.error('WFH can be requested up to 3 months in advance only.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await wfhService.create(
        formData.requestDate,
        formData.reason,
        isSingleDay ? formData.isHalfDay : false,
        end
      );
      const count = res?.createdCount ?? 1;
      toast.success(`WFH request submitted for ${count} day(s)! Manager and HR Admin have been notified.`);
      setFormData({ requestDate: '', endDate: '', reason: '', isHalfDay: false });
      setShowForm(false);
      fetchRequests();
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to submit request.';
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async (requestId: string) => {
    try {
      await wfhService.cancel(requestId);
      toast.success('Request cancelled.');
      fetchRequests();
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message || 'Failed to cancel.';
      toast.error(message);
    }
  };

  const getStatusBadge = (status: string) => {
    const styles: Record<string, string> = {
      PENDING: 'bg-yellow-100 text-yellow-700',
      APPROVED: 'bg-emerald-100 text-emerald-700',
      REJECTED: 'bg-red-100 text-red-700',
      CANCELLED: 'bg-slate-100 text-slate-600',
    };
    return (
      <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${styles[status] || 'bg-slate-100 text-slate-700'}`}>
        {status}
      </span>
    );
  };

  const formatDate = (iso: string) => {
    return new Date(iso + 'T00:00:00+05:30').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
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
      <Header title="Work From Home" subtitle="Request and manage WFH days" />
      <div className="p-6 max-w-6xl">
        {/* Request Button */}
        {!showForm && (
          <button
            onClick={() => setShowForm(true)}
            className="mb-6 px-4 py-2 bg-cyan-600 text-white rounded-lg text-[13px] font-medium hover:bg-cyan-700 transition-colors"
          >
            + New WFH Request
          </button>
        )}

        {/* Form */}
        {showForm && (
          <div className="bg-white rounded-xl border border-slate-200 p-6 mb-8">
            <h3 className="text-[15px] font-semibold text-slate-900 mb-4">New WFH Request</h3>
            <form onSubmit={handleSubmit}>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-4">
                <div>
                  <label className="block text-[12px] font-medium text-slate-600 mb-1.5">From Date</label>
                  <input
                    type="date"
                    value={formData.requestDate}
                    onChange={(e) => {
                      const nextFrom = e.target.value;
                      setFormData((prev) => ({
                        ...prev,
                        requestDate: nextFrom,
                        endDate: !prev.endDate || prev.endDate < nextFrom ? nextFrom : prev.endDate,
                        isHalfDay: nextFrom && prev.endDate && prev.endDate !== nextFrom ? false : prev.isHalfDay,
                      }));
                    }}
                    min={todayKey}
                    max={maxSelectable}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500"
                    required
                  />
                </div>
                <div>
                  <label className="block text-[12px] font-medium text-slate-600 mb-1.5">To Date</label>
                  <input
                    type="date"
                    value={formData.endDate || formData.requestDate}
                    onChange={(e) => {
                      const nextTo = e.target.value;
                      setFormData((prev) => ({
                        ...prev,
                        endDate: nextTo,
                        isHalfDay: prev.requestDate && nextTo !== prev.requestDate ? false : prev.isHalfDay,
                      }));
                    }}
                    min={formData.requestDate || todayKey}
                    max={maxSelectable}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500"
                    required
                  />
                </div>
                <div>
                  <label className="block text-[12px] font-medium text-slate-600 mb-1.5">Number of Days</label>
                  <input
                    type="text"
                    readOnly
                    value={numberOfDays > 0 ? `${numberOfDays} ${numberOfDays === 1 ? 'day' : 'days'}` : '—'}
                    className="w-full px-3 py-2 border border-slate-200 bg-slate-50 rounded-lg text-[13px] font-semibold text-slate-800 focus:outline-none"
                  />
                </div>
              </div>
              <p className="-mt-2 mb-4 text-[11px] text-slate-400">
                Open for today and future dates (up to 3 months ahead). Past days are not allowed.
              </p>

              <div className="mb-4">
                <label className="block text-[12px] font-medium text-slate-600 mb-1.5">Duration</label>
                <div className="flex flex-wrap gap-3">
                  <label className={`flex items-center gap-2 rounded-lg border px-3.5 py-2 text-[13px] cursor-pointer ${!formData.isHalfDay || !isSingleDay ? 'border-cyan-500 bg-cyan-50/60 text-cyan-800 font-medium' : 'border-slate-200 text-slate-600'}`}>
                    <input
                      type="radio"
                      name="wfhDuration"
                      checked={!formData.isHalfDay || !isSingleDay}
                      onChange={() => setFormData({ ...formData, isHalfDay: false })}
                      className="text-cyan-600"
                    />
                    Full Day
                  </label>
                  {isSingleDay && (
                    <label className={`flex items-center gap-2 rounded-lg border px-3.5 py-2 text-[13px] cursor-pointer ${formData.isHalfDay ? 'border-cyan-500 bg-cyan-50/60 text-cyan-800 font-medium' : 'border-slate-200 text-slate-600'}`}>
                      <input
                        type="radio"
                        name="wfhDuration"
                        checked={formData.isHalfDay}
                        onChange={() => setFormData({ ...formData, isHalfDay: true })}
                        className="text-cyan-600"
                      />
                      Half Day
                    </label>
                  )}
                </div>
              </div>

              {dayInfo && (dayInfo.isWeekend || dayInfo.holiday) ? (
                <div className="mb-4 rounded-lg border border-violet-200 bg-violet-50/70 px-3.5 py-2.5 text-[12px] text-violet-900">
                  <p className="font-medium">
                    {dayInfo.holiday
                      ? `This date is a company holiday (${dayInfo.holiday.name}).`
                      : 'This date is a Weekly Off (Saturday/Sunday).'}
                  </p>
                  <p className="mt-0.5">
                    Once approved, this day will open for punching in Attendance and you will be eligible for{' '}
                    <strong>{formData.isHalfDay ? '0.5 day' : '1.0 day'} Comp-Off</strong> (valid 3 months, FIFO lapse).
                    {compOffAvailable !== null && ` Current balance: ${compOffAvailable} day(s).`}
                  </p>
                </div>
              ) : dayInfo ? (
                <div className="mb-4 rounded-lg border border-cyan-200 bg-cyan-50/60 px-3.5 py-2.5 text-[12px] text-cyan-900">
                  Once approved, this day will open for punching in your Attendance calendar.
                </div>
              ) : null}
              <div className="mb-4">
                <label className="block text-[12px] font-medium text-slate-600 mb-1.5">Reason</label>
                <textarea
                  value={formData.reason}
                  onChange={(e) => setFormData({ ...formData, reason: e.target.value })}
                  rows={3}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-cyan-500"
                  placeholder="Briefly explain why you need to work from home"
                  required
                />
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 bg-cyan-600 text-white rounded-lg text-[13px] font-medium hover:bg-cyan-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  {submitting ? 'Submitting...' : 'Submit Request'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowForm(false)}
                  className="px-4 py-2 border border-slate-300 text-slate-700 rounded-lg text-[13px] font-medium hover:bg-slate-50 transition-colors"
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        )}

        {/* Requests List (Tabular) */}
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-200">
            <h3 className="text-[15px] font-semibold text-slate-900">My WFH Requests</h3>
          </div>
          {loading ? (
            <div className="p-8 text-center text-slate-500">Loading...</div>
          ) : requests.length === 0 ? (
            <div className="p-8 text-center text-slate-500">No WFH requests yet.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-left">
                  <tr>
                    <th className="px-6 py-3 text-[11px] font-semibold uppercase tracking-wide text-slate-400">Date</th>
                    <th className="px-6 py-3 text-[11px] font-semibold uppercase tracking-wide text-slate-400">Duration</th>
                    <th className="px-6 py-3 text-[11px] font-semibold uppercase tracking-wide text-slate-400">Reason</th>
                    <th className="px-6 py-3 text-[11px] font-semibold uppercase tracking-wide text-slate-400">Status</th>
                    <th className="px-6 py-3 text-right text-[11px] font-semibold uppercase tracking-wide text-slate-400">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {requests.map((req) => (
                    <tr key={req.id} className="hover:bg-slate-50/60 transition">
                      <td className="px-6 py-3.5 font-medium text-slate-900 whitespace-nowrap">
                        {formatDate(req.requestDate)}
                      </td>
                      <td className="px-6 py-3.5 whitespace-nowrap">
                        <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-600">
                          {req.isHalfDay ? 'Half Day (0.5)' : 'Full Day (1.0)'}
                        </span>
                      </td>
                      <td className="px-6 py-3.5 text-[13px] text-slate-600 max-w-md">
                        {req.reason}
                      </td>
                      <td className="px-6 py-3.5 whitespace-nowrap">
                        {getStatusBadge(req.status)}
                      </td>
                      <td className="px-6 py-3.5 text-right whitespace-nowrap">
                        {req.status === 'PENDING' ? (
                          <button
                            onClick={() => handleCancel(req.id)}
                            className="text-[13px] text-red-600 hover:text-red-700 font-medium"
                          >
                            Cancel
                          </button>
                        ) : (
                          <span className="text-xs text-slate-400">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </DashboardShell>
  );
}
