import { useCallback, useEffect, useMemo, useState } from 'react';
import { CalendarX2, Lock, Pencil } from 'lucide-react';
import DashboardShell from '../../components/layout/DashboardShell';
import Header from '../../components/layout/Header';
import { useAuth } from '../../contexts/AuthContext';
import {
  attendanceService,
  MyMatrix,
  MyMatrixDay,
  ApplyPunchResult,
  MANUAL_PUNCH_REASON_OPTIONS,
} from '../../services/attendance.service';
import EmptyState from '../../components/ui/EmptyState';
import Spinner from '../../components/ui/Spinner';
import Modal from '../../components/ui/Modal';
import Button from '../../components/ui/Button';
import Input from '../../components/ui/Input';
import toast from 'react-hot-toast';

const CARD = 'rounded-2xl border border-slate-200/80 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.04),0_8px_24px_-16px_rgba(15,23,42,0.12)]';

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export default function EmployeeAttendancePage() {
  const { user, logout } = useAuth();

  // Calendar defaults to the current month, but the data can be historical —
  // the picker spans 8 years back so old months stay reachable.
  const now = new Date();
  const [year, setYear] = useState(now.getFullYear());
  const [month, setMonth] = useState(now.getMonth() + 1);

  const [matrix, setMatrix] = useState<MyMatrix | null>(null);
  const [matrixLoading, setMatrixLoading] = useState(false);
  const [matrixError, setMatrixError] = useState<string | null>(null);

  // Day-click state
  const [selectedDay, setSelectedDay] = useState<MyMatrixDay | null>(null);
  const [punchIn, setPunchIn] = useState('');
  const [punchOut, setPunchOut] = useState('');
  const [punchReason, setPunchReason] = useState('');
  const [punchNote, setPunchNote] = useState('');
  const [applying, setApplying] = useState(false);
  const [quickPunching, setQuickPunching] = useState<'IN' | 'OUT' | null>(null);

  const loadMatrix = useCallback(async () => {
    setMatrixLoading(true);
    setMatrixError(null);
    try {
      setMatrix(await attendanceService.getMyMatrix(year, month));
    } catch {
      setMatrixError('Could not load the attendance calendar.');
    } finally {
      setMatrixLoading(false);
    }
  }, [year, month]);

  useEffect(() => {
    loadMatrix();
  }, [loadMatrix]);

  const daysInMonth = matrix?.daysInMonth ?? new Date(year, month, 0).getDate();
  const dayNumbers = useMemo(
    () => Array.from({ length: daysInMonth }, (_, i) => i + 1),
    [daysInMonth]
  );

  const openDayEditor = (day: MyMatrixDay) => {
    setSelectedDay(day);
    setPunchIn(day.in || '');
    setPunchOut(day.out || '');
    setPunchReason(day.manualReason || (day.hrUnlocked ? 'WFH_APPLIED_LATER' : ''));
    setPunchNote(day.manualNote || '');
  };

  const handleApply = async () => {
    if (!selectedDay || !punchIn) {
      toast.error('Punch-in time is required.');
      return;
    }
    if (selectedDay.hrUnlocked && !punchReason) {
      toast.error('Please select a reason for this attendance entry.');
      return;
    }
    if (punchReason === 'OTHER' && !punchNote.trim()) {
      toast.error('Please enter a brief remark when selecting Other.');
      return;
    }
    setApplying(true);
    try {
      const dateKey = `${year}-${String(month).padStart(2, '0')}-${String(selectedDay.day).padStart(2, '0')}`;
      const result: ApplyPunchResult = await attendanceService.applyPunch({
        date: dateKey,
        punchIn,
        punchOut: punchOut || undefined,
        reason: punchReason || undefined,
        note: punchNote.trim() || undefined,
      });
      toast.success(`Punch applied for ${dateKey} (${result.punchIn} – ${result.punchOut || '—'}).`);
      setSelectedDay(null);
      await loadMatrix();
    } catch (err: unknown) {
      const message =
        (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message ||
        'Could not apply the punch. Please try again.';
      toast.error(message);
    } finally {
      setApplying(false);
    }
  };

  const displayName = user?.profile?.firstName && user?.profile?.lastName
    ? `${user.profile.firstName} ${user.profile.lastName}`
    : user?.email || 'Employee';

  const isWfhAllocated = Boolean(matrix?.days?.[0]?.wfhAllocated);
  const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
  const istTodayY = istNow.getUTCFullYear();
  const istTodayM = istNow.getUTCMonth() + 1;
  const istTodayD = istNow.getUTCDate();
  const todayCell =
    year === istTodayY && month === istTodayM
      ? matrix?.days?.find((d) => d.day === istTodayD) || null
      : null;

  const handleQuickPunch = async (action: 'IN' | 'OUT') => {
    setQuickPunching(action);
    try {
      const res = await attendanceService.selfPunchNow(action);
      toast.success(
        action === 'IN'
          ? `Punched IN at ${res.punchIn}.`
          : `Punched OUT at ${res.punchOut || 'now'}.`
      );
      await loadMatrix();
    } catch (err: unknown) {
      const message =
        (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message ||
        `Could not record punch ${action.toLowerCase()}.`;
      toast.error(message);
    } finally {
      setQuickPunching(null);
    }
  };

  const SELECT =
    'h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-[13px] text-slate-700 shadow-sm outline-none transition-all focus:border-cyan-500 focus:ring-4 focus:ring-cyan-500/10';

  return (
    <DashboardShell role="EMPLOYEE" userName={displayName} userEmail={user?.email || ''} onLogout={logout}>
      <Header title="Attendance" subtitle="Your month-by-month punch calendar" />
      <div className="p-6 max-w-[92rem]">
        {(isWfhAllocated || todayCell?.wfh) && (
          <div className={`mb-4 flex flex-wrap items-center justify-between gap-4 border-cyan-200 bg-cyan-50/50 p-4 sm:p-5 ${CARD}`}>
            <div>
              <h3 className="text-[14px] font-bold text-slate-900">
                Daily WFH Punch — Today ({String(istTodayD).padStart(2, '0')}/{String(istTodayM).padStart(2, '0')}/{istTodayY})
              </h3>
              <p className="mt-0.5 text-xs text-slate-600">
                {todayCell?.in
                  ? `Punched In: ${todayCell.in}${todayCell.out ? ` · Punched Out: ${todayCell.out}` : ' · Not yet punched out'}`
                  : 'Click Punch In when you start work and Punch Out when you finish (recorded in live IST).'}
              </p>
            </div>
            <div className="flex items-center gap-2.5">
              <Button
                size="sm"
                onClick={() => void handleQuickPunch('IN')}
                disabled={quickPunching !== null || Boolean(todayCell?.in)}
                isLoading={quickPunching === 'IN'}
              >
                {todayCell?.in ? `In at ${todayCell.in}` : 'Punch In Now'}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void handleQuickPunch('OUT')}
                disabled={quickPunching !== null || !todayCell?.in}
                isLoading={quickPunching === 'OUT'}
              >
                {todayCell?.out ? `Update Punch Out (${todayCell.out})` : 'Punch Out Now'}
              </Button>
            </div>
          </div>
        )}

        <div className={`mb-4 flex flex-wrap items-end gap-4 p-4 sm:p-5 ${CARD}`}>
          <div>
            <label className="mb-1.5 block text-[12px] font-medium text-slate-600">Month</label>
            <select value={month} onChange={(e) => setMonth(Number(e.target.value))} className={SELECT}>
              {MONTH_NAMES.map((name, i) => (
                <option key={name} value={i + 1}>{name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1.5 block text-[12px] font-medium text-slate-600">Year</label>
            <select value={year} onChange={(e) => setYear(Number(e.target.value))} className={SELECT}>
              {Array.from({ length: 8 }, (_, i) => now.getFullYear() - 7 + i).map((y) => (
                <option key={y} value={y}>{y}</option>
              ))}
            </select>
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-4 self-end pb-2 text-xs text-slate-500">
            <span className="flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-emerald-100 ring-1 ring-inset ring-emerald-300" /> Present
            </span>
            <span className="flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-orange-100 ring-1 ring-inset ring-orange-300" /> Half day
            </span>
            <span className="flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-rose-100 ring-1 ring-inset ring-rose-300" /> Sick Leave (SL)
            </span>
            <span className="flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-sky-100 ring-1 ring-inset ring-sky-300" /> Casual Leave (CL)
            </span>
            <span className="flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-indigo-100 ring-1 ring-inset ring-indigo-300" /> Privilege / Paid (PL)
            </span>
            <span className="flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-violet-100 ring-1 ring-inset ring-violet-300" /> Comp-Off / CO Eligible
            </span>
            <span className="flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-red-100 ring-1 ring-inset ring-red-300" /> Holiday
            </span>
            <span className="flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-slate-100 ring-1 ring-inset ring-slate-300" /> Weekly off
            </span>
            <span className="flex items-center gap-1.5">
              <span className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-sm bg-cyan-50 text-cyan-600 ring-1 ring-inset ring-cyan-200">
                <Pencil size={7} />
              </span>
              You can apply a punch
            </span>
            <span className="flex items-center gap-1.5">
              <span className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-sm bg-slate-50 text-slate-400 ring-1 ring-inset ring-slate-200">
                <Lock size={7} />
              </span>
              Locked (device data)
            </span>
            {isWfhAllocated && (
              <span className="rounded-full bg-cyan-50 px-2 py-0.5 text-[11px] font-medium text-cyan-700 ring-1 ring-inset ring-cyan-200">
                WFH-allocated — today only is editable
              </span>
            )}
          </div>
        </div>

        {matrixError && (
          <p className="mb-4 rounded-lg bg-red-50 px-3.5 py-2.5 text-[13px] text-red-700 ring-1 ring-inset ring-red-100">{matrixError}</p>
        )}

        {matrixLoading ? (
          <div className="flex items-center justify-center gap-2.5 py-12 text-[13px] text-slate-500">
            <Spinner size="md" /> Loading calendar…
          </div>
        ) : !matrix || matrix.days.length === 0 ? (
          <div className={CARD}>
            <EmptyState
              icon={<CalendarX2 size={20} />}
              title="No attendance data"
              description="No records exist for this month yet."
            />
          </div>
        ) : (
          <>
          {/* Desktop: the month strip with sticky label columns */}
          <div className={`hidden overflow-x-auto md:block ${CARD}`}>
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr>
                  {/* The label columns are redundant on a personal calendar
                      (it's always your own row) — hide them on phones to
                      give the days more width; desktop keeps them sticky. */}
                  <th className="sticky left-0 z-20 hidden w-[5.5rem] min-w-[5.5rem] whitespace-nowrap border-r border-slate-100 bg-white px-3 py-2.5 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-400 md:table-cell">
                    Emp Code
                  </th>
                  <th className="sticky left-[5.5rem] z-20 hidden min-w-[11rem] whitespace-nowrap border-r border-slate-100 bg-white px-3 py-2.5 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-400 md:table-cell">
                    Emp Name
                  </th>
                  {dayNumbers.map((d) => {
                    const meta = matrix.days[d - 1];
                    return (
                      <th key={d} className={`w-[3.5rem] min-w-[3.5rem] max-w-[3.5rem] px-0.5 py-2.5 text-center text-[11px] font-semibold ${meta?.isOffDay ? (meta.holidayName ? 'text-red-400' : 'text-slate-400') : 'text-slate-400'}`}>
                        {d}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                <tr className="border-t border-slate-100">
                  <td className="sticky left-0 z-20 w-[5.5rem] min-w-[5.5rem] whitespace-nowrap border-r border-slate-100 bg-white px-3 py-2 font-medium text-slate-700">
                    {matrix.employee.employeeCode}
                  </td>
                  <td className="sticky left-[5.5rem] z-20 min-w-[11rem] whitespace-nowrap border-r border-slate-100 bg-white px-3 py-2 text-slate-600">
                    {matrix.employee.name || user?.email}
                  </td>
                  {matrix.days.map((cell) => (
                    <td key={cell.day} className="w-[3.5rem] min-w-[3.5rem] max-w-[3.5rem] px-0.5 py-1 align-middle">
                      {renderDayCell(cell, () => openDayEditor(cell))}
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
          </div>

          {/* Mobile: a compact 7-column week grid — the 31-day strip is too
              wide to swipe comfortably on a phone. Same day-editor on tap. */}
          <div className={`p-3 md:hidden ${CARD}`}>
            <p className="mb-2 truncate text-[11px] font-semibold uppercase tracking-wide text-slate-400">
              {matrix.employee.employeeCode} · {matrix.employee.name || user?.email}
            </p>
            <MobileDayGrid matrix={matrix} year={year} month={month} onOpen={openDayEditor} />
          </div>
          </>
        )}

        {!matrixLoading && matrix && matrix.days.length > 0 && (
          <p className="mt-3 text-[11px] leading-relaxed text-slate-400">
            {isWfhAllocated ? (
              <>You are WFH-allocated: device attendance does not apply to you. Enter today's punch-in / punch-out
              (today only — previous and future days stay locked). Punch-in cannot be back-dated and punch-out
              cannot be pre-dated. Punching on a weekly off or a holiday earns a comp-off credit.</>
            ) : (
              <>Click a day to view or apply punches. Days with device attendance are locked — they come from your
              biometric import and cannot be edited here. You can apply a punch-in / punch-out only on days with an
              approved WFH request that have no device data. Approved WFH or machine attendance on a weekly off
              (Sat/Sun) or a holiday is eligible for Comp-Off.</>
            )}
          </p>
        )}

        {/* Day editor */}
        <Modal
          isOpen={!!selectedDay}
          onClose={() => setSelectedDay(null)}
          title={
            selectedDay
              ? `Day ${selectedDay.day}, ${MONTH_NAMES[month - 1]} ${year}`
              : ''
          }
          size="sm"
          footer={
            selectedDay && (
              <>
                <Button variant="ghost" onClick={() => setSelectedDay(null)}>
                  Close
                </Button>
                {selectedDay.canSelfPunch && (
                  <Button variant="primary" onClick={handleApply} isLoading={applying}>
                    Apply Punch
                  </Button>
                )}
              </>
            )
          }
        >
          {selectedDay && (
            <div className="space-y-4">
              {selectedDay.hrUnlocked && selectedDay.canSelfPunch && (
                <p className="rounded-lg bg-amber-50 px-3 py-2 text-[12px] text-amber-800 ring-1 ring-inset ring-amber-200">
                  HR enabled this day for you to enter attendance. Please select the reason below (e.g. Work From Home applied later) along with your punch times.
                </p>
              )}
              {selectedDay.wfhAllocated && selectedDay.canSelfPunch && !selectedDay.hrUnlocked && (
                <p className="rounded-lg bg-cyan-50 px-3 py-2 text-[12px] text-cyan-800 ring-1 ring-inset ring-cyan-100">
                  You are WFH-allocated — exempt from device attendance. Enter today's punch-in / punch-out
                  below. Punch-in cannot be back-dated and punch-out cannot be pre-dated.
                </p>
              )}
              {selectedDay.wfhAllocated && !selectedDay.canSelfPunch && (
                <p className="rounded-lg bg-slate-50 px-3 py-2 text-[12px] text-slate-600 ring-1 ring-inset ring-slate-200">
                  This day is locked — as a WFH-allocated employee you can only enter a punch for today.
                </p>
              )}
              {selectedDay.holidayName && (
                <p className="rounded-lg bg-red-50 px-3 py-2 text-[12px] text-red-700 ring-1 ring-inset ring-red-100">
                  {selectedDay.holidayName} — holiday. A punch this day earns a comp-off credit.
                </p>
              )}
              {selectedDay.isWeeklyOff && !selectedDay.holidayName && (
                <p className="rounded-lg bg-slate-50 px-3 py-2 text-[12px] text-slate-600 ring-1 ring-inset ring-slate-200">
                  Weekly off (Saturday/Sunday). A punch this day earns a comp-off credit.
                </p>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-slate-600">Punch In</label>
                  <Input
                    type="time"
                    value={punchIn}
                    onChange={(e) => setPunchIn(e.target.value)}
                    disabled={!selectedDay.canSelfPunch}
                    placeholder="--:--"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-slate-600">Punch Out</label>
                  <Input
                    type="time"
                    value={punchOut}
                    onChange={(e) => setPunchOut(e.target.value)}
                    disabled={!selectedDay.canSelfPunch}
                    placeholder="--:--"
                  />
                </div>
              </div>

              {(selectedDay.canSelfPunch || selectedDay.manualReasonLabel || selectedDay.appliedLater) && (
                <div className="space-y-2.5">
                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-slate-600">
                      Reason {selectedDay.hrUnlocked && selectedDay.canSelfPunch ? <span className="text-red-500">*</span> : <span className="font-normal text-slate-400">(optional)</span>}
                    </label>
                    <select
                      value={punchReason}
                      onChange={(e) => setPunchReason(e.target.value)}
                      disabled={!selectedDay.canSelfPunch}
                      className={`${SELECT} disabled:bg-slate-50 disabled:text-slate-500`}
                    >
                      <option value="">Select reason…</option>
                      {MANUAL_PUNCH_REASON_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                  </div>
                  {(selectedDay.canSelfPunch || punchNote) && (
                    <div>
                      <label className="mb-1 block text-[12px] font-medium text-slate-600">
                        Remarks {punchReason === 'OTHER' && selectedDay.canSelfPunch ? <span className="text-red-500">*</span> : <span className="font-normal text-slate-400">(optional)</span>}
                      </label>
                      <Input
                        type="text"
                        value={punchNote}
                        onChange={(e) => setPunchNote(e.target.value)}
                        disabled={!selectedDay.canSelfPunch}
                        maxLength={255}
                        placeholder="Brief note for HR (optional)"
                      />
                    </div>
                  )}
                </div>
              )}

              {!selectedDay.canSelfPunch && (
                <p className="text-[12px] leading-relaxed text-slate-500">
                  {selectedDay.locked ? (
                    <>This day has device attendance and is <span className="font-medium text-slate-700">locked</span>. Corrections go through HR.</>
                  ) : selectedDay.hasPunch ? (
                    <>Your punch times for this day are shown above. Manual entries can be re-applied on approved WFH days.</>
                  ) : (
                    <>You can apply a punch here only on a day with an approved WFH request. Apply for WFH first, and once approved, come back to punch in/out.</>
                  )}
                </p>
              )}

              {selectedDay.status && (
                <p className="text-[12px] text-slate-500">
                  Day status:{' '}
                  <span className="font-medium text-slate-700">
                    {selectedDay.compOffEligible ? 'Comp-Off Eligible (Off-day attendance)'
                      : selectedDay.status === 'P' ? 'Present'
                      : selectedDay.status === 'FHDL' ? 'First Half Day Leave'
                      : selectedDay.status === 'SHDL' ? 'Second Half Day Leave'
                      : selectedDay.status === 'LWP' ? 'Loss of Pay'
                      : selectedDay.status === 'L' ? `Leave${selectedDay.leaveType ? ` (${selectedDay.leaveType})` : ''}`
                      : selectedDay.status === 'WFH' ? 'Work From Home'
                      : selectedDay.status === 'CO' ? 'Comp-Off'
                      : 'No data'}
                  </span>
                </p>
              )}
            </div>
          )}
        </Modal>
      </div>
    </DashboardShell>
  );
}

function getLeaveTheme(leaveType?: string | null): { cell: string; text: string; short: string } {
  const t = String(leaveType || '').toUpperCase();
  if (t.includes('SICK') || t === 'SL') {
    return { cell: 'border-rose-200 bg-rose-50', text: 'text-rose-700', short: 'SL' };
  }
  if (t.includes('CASUAL') || t === 'CL') {
    return { cell: 'border-sky-200 bg-sky-50', text: 'text-sky-700', short: 'CL' };
  }
  if (t.includes('PRIVILEGE') || t.includes('EARNED') || t.includes('PAID') || t === 'PL' || t === 'EL') {
    return { cell: 'border-indigo-200 bg-indigo-50', text: 'text-indigo-700', short: t === 'EL' ? 'EL' : 'PL' };
  }
  if (t.includes('COMP') || t === 'CO') {
    return { cell: 'border-violet-200 bg-violet-50', text: 'text-violet-700', short: 'CO' };
  }
  if (t.includes('UNPAID') || t.includes('LOP') || t === 'LWP') {
    return { cell: 'border-red-300 bg-red-100', text: 'text-red-800', short: 'LWP' };
  }
  return { cell: 'border-rose-200 bg-rose-50', text: 'text-rose-700', short: 'Leave' };
}

// Mirrors the HR matrix cell rendering, plus the two employee-specific states
// (locked / you-can-apply). Cells are clickable so an employee opens the day
// editor.
function renderDayCell(cell: MyMatrixDay, onOpen: () => void) {
  const base =
    'group relative mx-auto flex h-[3.25rem] w-[3.25rem] flex-col items-center justify-center overflow-hidden rounded-md border px-0.5 text-center transition';

  // Approved leave day (colored by leave type: SL, CL, PL/EL, CO, LWP).
  if (cell.onLeave || cell.status === 'L') {
    const theme = getLeaveTheme(cell.leaveType);
    return (
      <button
        type="button"
        onClick={onOpen}
        title={`Approved Leave (${cell.leaveType || theme.short})`}
        className={`${base} ${theme.cell} hover:ring-2 hover:ring-cyan-400/30`}
      >
        <span className={`text-[10px] font-semibold ${theme.text}`}>{theme.short}</span>
      </button>
    );
  }

  // Comp-Off (used or CO-eligible machine/WFH attendance on a Weekly Off / Holiday).
  if (cell.status === 'CO' || cell.compOffEligible) {
    return (
      <button
        type="button"
        onClick={onOpen}
        title={cell.compOffEligible ? 'Comp-Off Eligible (attendance on weekly off / holiday). Click to view.' : 'Comp-Off'}
        className={`${base} border-violet-200 bg-violet-50 hover:ring-2 hover:ring-violet-400/30`}
      >
        <span className="flex items-center gap-0.5 text-[9px] font-semibold text-violet-700">
          {cell.locked && <Lock size={8} className="text-violet-500" />}
          {cell.compOffEligible ? 'CO Elig.' : 'CO'}
        </span>
        {cell.in && <span className="text-[9px] text-violet-600">{cell.in}</span>}
      </button>
    );
  }

  // Today's day for a WFH-allocated employee or an approved WFH day without device punch.
  if (cell.canSelfPunch) {
    const hasTimes = !!cell.in;
    return (
      <button
        type="button"
        onClick={onOpen}
        title={hasTimes ? 'Your applied punch. Click to edit.' : 'Approved WFH — click to apply punch-in / punch-out.'}
        className={`${base} ${hasTimes
          ? cell.status === 'P'
            ? 'border-cyan-200 bg-cyan-50 hover:ring-2 hover:ring-cyan-400/40'
            : 'border-cyan-200 bg-cyan-50/60 hover:ring-2 hover:ring-cyan-400/40'
          : 'border-dashed border-cyan-400 bg-cyan-50/40 hover:ring-2 hover:ring-cyan-400/40'}`}
      >
        {hasTimes ? (
          <>
            <span className="text-[10px] font-semibold text-cyan-800">{cell.in}</span>
            <span className="text-[10px] text-cyan-600">{cell.out || '—'}</span>
          </>
        ) : (
          <span className="flex flex-col items-center text-cyan-700">
            <Pencil size={10} />
            <span className="text-[9px] font-semibold">{cell.wfh ? 'WFH' : 'Apply'}</span>
          </span>
        )}
      </button>
    );
  }

  // Read-only days: device-locked (non-allocated) or a WFH-allocated day that
  // is not today (previous / future stay locked) — show stored times muted.
  if (cell.hasPunch && (cell.locked || cell.wfhAllocated)) {
    const allocatedReadOnly = Boolean(cell.wfhAllocated);
    const isHalf = cell.status === 'FHDL' || cell.status === 'SHDL';
    const isLwp = cell.status === 'LWP';
    const tone =
      !allocatedReadOnly && cell.status === 'P'
        ? 'border-emerald-300 bg-emerald-100 text-emerald-900'
        : !allocatedReadOnly && isLwp
          ? 'border-red-200 bg-red-50 text-red-700'
          : !allocatedReadOnly && cell.status === 'SHDL'
            ? 'border-amber-300 bg-amber-100 text-amber-900'
            : !allocatedReadOnly && isHalf
              ? 'border-orange-300 bg-orange-100 text-orange-900'
              : 'border-slate-200 bg-slate-50 text-slate-700';
    return (
      <button
        type="button"
        onClick={onOpen}
        title={cell.locked && !allocatedReadOnly ? 'Locked — device attendance. Click to view.' : allocatedReadOnly ? 'Locked — only today can be edited. Click to view.' : 'Click to view.'}
        className={`${base} ${tone} hover:ring-2 hover:ring-cyan-400/30`}
      >
        <span className={`flex items-center gap-0.5 text-[10px] font-semibold ${allocatedReadOnly ? 'text-slate-500' : ''}`}>
          {cell.locked && <Lock size={8} className="opacity-60" />}
          {cell.in}
        </span>
        <span className="text-[10px] opacity-80">{cell.out || '—'}</span>
        {!allocatedReadOnly && (isHalf || isLwp) && (
          <span className="rounded-sm bg-white/70 px-1 text-[8px] font-semibold leading-tight">
            {cell.status}
          </span>
        )}
      </button>
    );
  }

  // Holiday.
  if (cell.holidayName) {
    return (
      <button
        type="button"
        onClick={onOpen}
        title={cell.holidayName}
        className={`${base} border-red-200 bg-red-50 hover:ring-2 hover:ring-red-400/30`}
      >
        <span className="text-[10px] font-semibold text-red-600">{cell.holidayName}</span>
        {cell.in && <span className="text-[10px] text-red-500/80">{cell.in}–{cell.out || '—'}</span>}
      </button>
    );
  }

  // Weekly off.
  if (cell.isWeeklyOff) {
    return (
      <button
        type="button"
        onClick={onOpen}
        title="Weekly off (Sat/Sun)"
        className={`${base} border-slate-200 bg-slate-50 hover:ring-2 hover:ring-cyan-400/30`}
      >
        <span className="text-[10px] font-semibold text-slate-400">Off</span>
      </button>
    );
  }

  // Plain working day with no data.
  return (
    <button
      type="button"
      onClick={onOpen}
      title="No attendance — no punch, no WFH, no leave"
      className={`${base} border-dashed border-slate-300 bg-white hover:ring-2 hover:ring-cyan-400/30`}
    >
      <span className="text-[10px] text-slate-300">—</span>
    </button>
  );
}

// Compact 7-column week grid for phones: the 31-day strip is too wide to
// swipe comfortably on a phone, so mobile gets one row per week. Tapping a
// cell opens the same day editor; the desktop strip (md+) is unchanged.
function MobileDayGrid({ matrix, year, month, onOpen }: {
  matrix: MyMatrix;
  year: number;
  month: number;
  onOpen: (day: MyMatrixDay) => void;
}) {
  const cells: (MyMatrixDay | null)[] = [
    // Leading blanks so weeks start on Sunday, mirroring the calendar.
    ...Array.from({ length: new Date(year, month - 1, 1).getDay() }, () => null),
    ...matrix.days,
  ];
  const weeks: (MyMatrixDay | null)[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));

  return (
    <div>
      <div className="grid grid-cols-7 gap-1.5">
        {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((d, i) => (
          <div key={i} className="text-center text-[10px] font-semibold uppercase text-slate-400">{d}</div>
        ))}
      </div>
      <div className="mt-1.5 space-y-1.5">
        {weeks.map((week, wi) => (
          <div key={wi} className="grid grid-cols-7 gap-1.5">
            {week.map((day, di) =>
              day ? (
                <button
                  key={day.day}
                  type="button"
                  onClick={() => onOpen(day)}
                  title={`Day ${day.day}`}
                  className={`flex h-12 flex-col items-center justify-center rounded-md border text-center ${mobileCellTone(day)}`}
                >
                  <span className="text-[10px] font-semibold text-slate-700">{day.day}</span>
                  {day.canSelfPunch && !day.in ? (
                    <Pencil size={9} className="text-cyan-600" />
                  ) : day.in ? (
                    <span className="text-[8px] text-slate-500">{day.in}</span>
                  ) : day.wfhAllocated ? (
                    <span className="text-[8px] text-cyan-600">WFH</span>
                  ) : day.holidayName ? (
                    <span className="text-[8px] text-red-400">Hol</span>
                  ) : day.isWeeklyOff ? (
                    <span className="text-[8px] text-slate-300">Off</span>
                  ) : (
                    <span className="text-[8px] text-slate-300">{day.status === 'LWP' ? 'LWP' : '—'}</span>
                  )}
                </button>
              ) : (
                <div key={`empty-${wi}-${di}`} />
              )
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function mobileCellTone(cell: MyMatrixDay): string {
  if (cell.onLeave || cell.status === 'L') {
    return getLeaveTheme(cell.leaveType).cell;
  }
  if (cell.status === 'CO' || cell.compOffEligible) {
    return 'border-violet-200 bg-violet-50';
  }
  if (cell.canSelfPunch) {
    return cell.in ? 'border-cyan-200 bg-cyan-50' : 'border-dashed border-cyan-400 bg-cyan-50/40';
  }
  if (cell.in) {
    if (cell.wfhAllocated) return 'border-slate-200 bg-slate-50';
    switch (cell.status) {
      case 'P': return 'border-emerald-200 bg-emerald-50';
      case 'FHDL':
      case 'SHDL': return 'border-amber-200 bg-amber-50';
      case 'LWP': return 'border-rose-200 bg-rose-50';
      default: return 'border-slate-200 bg-white';
    }
  }
  if (cell.holidayName) return 'border-red-200 bg-red-50';
  if (cell.isWeeklyOff) return 'border-slate-200 bg-slate-50';
  return 'border-dashed border-slate-200 bg-white';
}
