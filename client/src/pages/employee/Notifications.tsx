import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bell, CheckCheck } from 'lucide-react';
import DashboardShell from '../../components/layout/DashboardShell';
import Header from '../../components/layout/Header';
import { useAuth } from '../../contexts/AuthContext';
import { notificationService, AppNotification } from '../../services/notification.service';

export default function EmployeeNotificationsPage() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(true);

  const displayName =
    user?.profile?.firstName && user?.profile?.lastName
      ? `${user.profile.firstName} ${user.profile.lastName}`
      : user?.email || 'Employee';

  useEffect(() => {
    let mounted = true;
    notificationService
      .list(50)
      .then((res) => {
        if (!mounted) return;
        setNotifications(res.notifications || []);
        setUnreadCount(res.unreadCount || 0);
      })
      .catch(() => {})
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, []);

  const handleOpen = async (n: AppNotification) => {
    if (!n.isRead) {
      await notificationService.markRead(n.id).catch(() => {});
      setNotifications((prev) => prev.map((x) => (x.id === n.id ? { ...x, isRead: true } : x)));
      setUnreadCount((c) => Math.max(0, c - 1));
    }
    if (n.link) navigate(n.link);
  };

  const handleMarkAllRead = async () => {
    await notificationService.markAllRead().catch(() => {});
    setNotifications((prev) => prev.map((x) => ({ ...x, isRead: true })));
    setUnreadCount(0);
  };

  return (
    <DashboardShell role={user?.role || 'EMPLOYEE'} userName={displayName} userEmail={user?.email || ''} onLogout={logout}>
      <Header title="Notifications" subtitle="Updates on your leaves, payslips, and requests" />
      <div className="p-6 max-w-3xl">
        <div className="rounded-2xl border border-slate-200/80 bg-white shadow-sm overflow-hidden">
          <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5">
            <div className="flex items-center gap-2">
              <Bell size={16} className="text-cyan-600" />
              <h3 className="text-[14px] font-semibold text-slate-900">
                All Notifications {unreadCount > 0 ? `(${unreadCount} unread)` : ''}
              </h3>
            </div>
            {unreadCount > 0 && (
              <button
                onClick={() => void handleMarkAllRead()}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-cyan-600 hover:text-cyan-700"
              >
                <CheckCheck size={14} /> Mark all read
              </button>
            )}
          </div>

          {loading ? (
            <p className="p-8 text-center text-sm text-slate-400">Loading notifications…</p>
          ) : notifications.length === 0 ? (
            <p className="p-10 text-center text-sm text-slate-400">You are all caught up — no notifications yet.</p>
          ) : (
            <div className="divide-y divide-slate-100">
              {notifications.map((n) => (
                <button
                  key={n.id}
                  onClick={() => void handleOpen(n)}
                  className={`w-full px-5 py-4 text-left transition hover:bg-slate-50 ${!n.isRead ? 'bg-cyan-50/40' : ''}`}
                >
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-[13px] font-semibold text-slate-900">{n.title}</span>
                    <span className="text-[11px] text-slate-400">
                      {new Date(n.createdAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}
                    </span>
                  </div>
                  <p className="mt-1 text-[13px] text-slate-600">{n.message}</p>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </DashboardShell>
  );
}
