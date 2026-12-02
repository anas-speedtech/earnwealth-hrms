import { FormEvent, useState } from 'react';
import DashboardShell from '../../components/layout/DashboardShell';
import Header from '../../components/layout/Header';
import Button from '../../components/ui/Button';
import Input from '../../components/ui/Input';
import { useAuth } from '../../contexts/AuthContext';
import { authService } from '../../services/auth.service';
import toast from 'react-hot-toast';

const CARD =
  'rounded-2xl border border-slate-200/80 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.04),0_8px_24px_-16px_rgba(15,23,42,0.12)]';

export default function SuperAdminSettingsPage() {
  const { user, logout } = useAuth();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [saving, setSaving] = useState(false);

  const displayName =
    user?.profile?.firstName && user?.profile?.lastName
      ? `${user.profile.firstName} ${user.profile.lastName}`
      : user?.email || 'User';

  const handlePasswordChange = async (e: FormEvent) => {
    e.preventDefault();
    if (!currentPassword) {
      toast.error('Enter your current password.');
      return;
    }
    if (newPassword.length < 8) {
      toast.error('New password must be at least 8 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error('New password and confirmation do not match.');
      return;
    }
    setSaving(true);
    try {
      await authService.changePassword(currentPassword, newPassword);
      toast.success('Password changed successfully.');
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
    } catch (err: unknown) {
      const msg =
        (err as { response?: { data?: { error?: { message?: string }; message?: string } } })?.response?.data?.error?.message ||
        (err as { response?: { data?: { message?: string } } })?.response?.data?.message ||
        'Could not update password.';
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <DashboardShell
      role={user?.role || 'EMPLOYEE'}
      userName={displayName}
      userEmail={user?.email || ''}
      onLogout={logout}
    >
      <Header title="Settings" subtitle="Account, security, and session information" />
      <div className="p-6 max-w-3xl space-y-5">
        <div className={`p-5 sm:p-6 ${CARD}`}>
          <h3 className="mb-4 text-[15px] font-bold tracking-tight text-slate-900">Signed in account</h3>
          <dl className="space-y-3 text-sm">
            <div className="flex justify-between gap-4">
              <dt className="text-xs font-medium uppercase tracking-wide text-slate-400">Name</dt>
              <dd className="font-semibold text-slate-900">{displayName}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-xs font-medium uppercase tracking-wide text-slate-400">Email</dt>
              <dd className="font-semibold text-slate-900">{user?.email}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-xs font-medium uppercase tracking-wide text-slate-400">Role</dt>
              <dd className="font-semibold text-slate-900">{user?.role}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-xs font-medium uppercase tracking-wide text-slate-400">Account ID</dt>
              <dd className="font-semibold text-slate-900">{user?.id}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-xs font-medium uppercase tracking-wide text-slate-400">Session</dt>
              <dd className="font-semibold text-slate-900">Active</dd>
            </div>
          </dl>
        </div>

        <div className={`p-5 sm:p-6 ${CARD}`}>
          <h3 className="mb-1 text-[15px] font-bold tracking-tight text-slate-900">Change Password</h3>
          <p className="mb-4 text-xs text-slate-500">Update your login password. Minimum 8 characters.</p>
          <form onSubmit={handlePasswordChange} className="space-y-4 max-w-md">
            <Input
              label="Current Password"
              type="password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              required
              disabled={saving}
            />
            <Input
              label="New Password"
              type="password"
              placeholder="At least 8 characters"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              required
              disabled={saving}
            />
            <Input
              label="Confirm New Password"
              type="password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              required
              disabled={saving}
            />
            <Button type="submit" isLoading={saving}>
              Update Password
            </Button>
          </form>
        </div>
      </div>
    </DashboardShell>
  );
}
