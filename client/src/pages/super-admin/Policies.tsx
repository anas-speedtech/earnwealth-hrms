import { useEffect, useState } from 'react';
import DashboardShell from '../../components/layout/DashboardShell';
import Header from '../../components/layout/Header';
import { useAuth } from '../../contexts/AuthContext';
import { compoffService, type CompOffPolicy } from '../../services/compoff.service';
import toast from 'react-hot-toast';

export default function SuperAdminPoliciesPage() {
  const { user, logout } = useAuth();
  const [policy, setPolicy] = useState<CompOffPolicy | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expiryMonths, setExpiryMonths] = useState('3');
  const [minWorkedHours, setMinWorkedHours] = useState('4');
  const [maxDaysPerMonth, setMaxDaysPerMonth] = useState('2');
  const [isSubmitting, setIsSubmitting] = useState(false);

  const canManage = user?.role === 'SUPER_ADMIN' || user?.role === 'HR_ADMIN';

  useEffect(() => {
    let mounted = true;
    compoffService
      .getPolicy()
      .then((current) => {
        if (!mounted) return;
        setPolicy(current);
        setExpiryMonths(String(current.expiryMonths ?? 3));
        setMinWorkedHours(String(current.minWorkedHours ?? 4));
        setMaxDaysPerMonth(String(current.maxDaysPerMonth ?? 2));
      })
      .catch(() => {
        if (mounted) setError('Could not load the comp-off policy.');
      })
      .finally(() => {
        if (mounted) setIsLoading(false);
      });
    return () => {
      mounted = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setIsSubmitting(true);
    setError(null);
    try {
      const updated = await compoffService.updatePolicy({
        expiryMonths: Number(expiryMonths),
        minWorkedHours: Number(minWorkedHours),
        maxDaysPerMonth: Number(maxDaysPerMonth),
      });
      toast.success('Comp-off policy updated.');
      setPolicy(updated);
      setExpiryMonths(String(updated.expiryMonths ?? expiryMonths));
      setMinWorkedHours(String(updated.minWorkedHours ?? minWorkedHours));
      setMaxDaysPerMonth(String(updated.maxDaysPerMonth ?? maxDaysPerMonth));
    } catch {
      setError('Could not update the policy.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const displayName = user?.profile?.firstName && user?.profile?.lastName
    ? `${user.profile.firstName} ${user.profile.lastName}`
    : user?.email || 'Super Admin';

  return (
    <DashboardShell role="SUPER_ADMIN" userName={displayName} userEmail={user?.email || ''} onLogout={logout}>
      <Header title="Policies" subtitle="Comp-off credit policy" />
      <div className="p-8 max-w-3xl">
        {error && <p className="mb-4 rounded-lg bg-red-50 px-3 py-2 text-[13px] text-red-700">{error}</p>}

        {isLoading || !policy ? (
          <p className="text-slate-500">Loading policy…</p>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-6 rounded-xl border border-slate-200 bg-white p-6">
            <div>
              <h3 className="text-[15px] font-semibold text-slate-900">Credit expiry</h3>
              <p className="mt-1 text-[13px] text-slate-500">
                Comp-off days expire this many months after they are earned.
              </p>
              <label className="mt-4 block text-[13px] font-medium text-slate-700" htmlFor="expiry">
                Expiry months
              </label>
              <input
                id="expiry"
                className="mt-1 w-32 rounded-lg border border-slate-300 px-3 py-2 text-sm"
                type="number"
                min={1}
                value={expiryMonths}
                onChange={(e) => setExpiryMonths(e.target.value)}
              />
            </div>

            <div>
              <h3 className="text-[15px] font-semibold text-slate-900">Working hours rule</h3>
              <p className="mt-1 text-[13px] text-slate-500">
                Only days with sufficient office hours count towards earned comp-off.
              </p>
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="block text-[13px] font-medium text-slate-700" htmlFor="minHours">
                    Minimum worked hours
                  </label>
                  <input
                    id="minHours"
                    className="mt-1 w-32 rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    type="number"
                    min={0}
                    step="0.5"
                    value={minWorkedHours}
                    onChange={(e) => setMinWorkedHours(e.target.value)}
                  />
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-slate-700" htmlFor="maxDays">
                    Maximum days per month
                  </label>
                  <input
                    id="maxDays"
                    className="mt-1 w-32 rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    type="number"
                    min={1}
                    value={maxDaysPerMonth}
                    onChange={(e) => setMaxDaysPerMonth(e.target.value)}
                  />
                </div>
              </div>
            </div>

            {canManage ? (
              <button
                type="submit"
                disabled={isSubmitting}
                className="px-4 py-2 bg-cyan-600 text-white rounded-lg text-[13px] font-medium hover:bg-cyan-700 transition-colors disabled:opacity-50"
              >
                {isSubmitting ? 'Saving…' : 'Save Policy'}
              </button>
            ) : (
              <p className="text-[13px] text-slate-400">Only Super Admins and Admins can change this policy.</p>
            )}
          </form>
        )}
      </div>
    </DashboardShell>
  );
}
