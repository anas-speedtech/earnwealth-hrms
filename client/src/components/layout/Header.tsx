import { ReactNode, useState, useRef, useEffect } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowLeft, Bell, Briefcase, CheckCheck, ChevronDown, LogOut, Menu, Settings, User, UserRound } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { useMobileNav } from './MobileNavContext';
import { notificationService, AppNotification } from '../../services/notification.service';

interface HeaderProps {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  backTo?: string;
}

/**
 * Compact top bar: hamburger (mobile only) + breadcrumb-style page title on
 * the left, session controls (notifications + profile menu) on the right.
 * The hamburger toggles the DashboardShell's off-canvas sidebar drawer on
 * mobile (the drawer state is bridged through MobileNavContext, because the
 * Header is rendered inside the page, not the shell).
 */
export default function Header({ title, subtitle, actions, backTo }: HeaderProps) {
  const { toggle: toggleMobileNav } = useMobileNav();
  const { user, logout, avatarUrl, hrViewMode, setHrViewMode, isPersonalView } = useAuth();
  const navigate = useNavigate();
  const [menuOpen, setMenuOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);
  const notifRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let mounted = true;
    notificationService.list(15)
      .then((res) => {
        if (!mounted) return;
        setNotifications(res.notifications || []);
        setUnreadCount(res.unreadCount || 0);
      })
      .catch(() => {});
    return () => { mounted = false; };
  }, []);

  const displayName =
    user?.profile?.firstName && user?.profile?.lastName
      ? `${user.profile.firstName} ${user.profile.lastName}`
      : user?.email || 'Account';

  const initials = displayName
    .split(' ')
    .map((p) => p[0])
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase();

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
      if (notifRef.current && !notifRef.current.contains(event.target as Node)) {
        setNotifOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleNotificationClick = async (n: AppNotification) => {
    if (!n.isRead) {
      await notificationService.markRead(n.id).catch(() => {});
      setNotifications((prev) => prev.map((x) => (x.id === n.id ? { ...x, isRead: true } : x)));
      setUnreadCount((c) => Math.max(0, c - 1));
    }
    setNotifOpen(false);
    if (n.link) navigate(n.link);
  };

  const handleMarkAllRead = async () => {
    await notificationService.markAllRead().catch(() => {});
    setNotifications((prev) => prev.map((x) => ({ ...x, isRead: true })));
    setUnreadCount(0);
  };

  const handleSwitchMode = (mode: 'HR_ADMIN' | 'PERSONAL') => {
    if (mode === hrViewMode) return;
    setHrViewMode(mode);
    navigate(mode === 'PERSONAL' ? '/employee/dashboard' : '/hr/dashboard');
  };

  return (
    <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center border-b border-slate-200/80 bg-white/95 px-5 backdrop-blur-md sm:px-6">
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <button
          type="button"
          aria-label="Open menu"
          onClick={toggleMobileNav}
          className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-700 lg:hidden"
        >
          <Menu size={16} />
        </button>
        {backTo && (
          <Link
            to={backTo}
            aria-label="Back to list"
            title="Back"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-slate-200 text-slate-500 transition hover:bg-slate-100 hover:text-slate-800"
          >
            <ArrowLeft size={15} />
          </Link>
        )}
        <h1 className="truncate text-[15px] font-bold tracking-tight text-slate-900">{title}</h1>
        {subtitle && <p className="hidden truncate text-[12px] text-slate-400 md:block">{subtitle}</p>}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {user?.role === 'HR_ADMIN' && (
          <div
            role="group"
            aria-label="Switch workspace mode"
            className="inline-flex items-center rounded-full border border-slate-200 bg-slate-100/90 p-0.5 shadow-sm"
          >
            <button
              type="button"
              onClick={() => handleSwitchMode('HR_ADMIN')}
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold transition ${
                hrViewMode === 'HR_ADMIN'
                  ? 'bg-white text-cyan-700 shadow-sm ring-1 ring-slate-200/80'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              <Briefcase size={12} />
              <span>HR Admin</span>
            </button>
            <button
              type="button"
              onClick={() => handleSwitchMode('PERSONAL')}
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold transition ${
                hrViewMode === 'PERSONAL'
                  ? 'bg-white text-cyan-700 shadow-sm ring-1 ring-slate-200/80'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              <User size={12} />
              <span>Personal</span>
            </button>
          </div>
        )}

        <div ref={notifRef} className="relative">
          <button
            aria-label="Notifications"
            onClick={() => setNotifOpen((o) => !o)}
            className="relative grid h-8 w-8 place-items-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-700"
          >
            <Bell size={15} />
            {unreadCount > 0 && (
              <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-cyan-500 ring-2 ring-white" />
            )}
          </button>
          {notifOpen && (
            <div className="absolute right-0 mt-2 w-80 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-lg z-30">
              <div className="flex items-center justify-between border-b border-slate-100 px-3.5 py-2.5">
                <span className="text-xs font-semibold text-slate-900">
                  Notifications {unreadCount > 0 ? `(${unreadCount})` : ''}
                </span>
                {unreadCount > 0 && (
                  <button
                    onClick={() => void handleMarkAllRead()}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-cyan-600 hover:text-cyan-700"
                  >
                    <CheckCheck size={12} /> Mark all read
                  </button>
                )}
              </div>
              <div className="max-h-80 divide-y divide-slate-100 overflow-y-auto">
                {notifications.length === 0 ? (
                  <p className="px-4 py-6 text-center text-xs text-slate-400">No notifications yet.</p>
                ) : (
                  notifications.map((n) => (
                    <button
                      key={n.id}
                      onClick={() => void handleNotificationClick(n)}
                      className={`w-full px-3.5 py-2.5 text-left transition hover:bg-slate-50 ${!n.isRead ? 'bg-cyan-50/40' : ''}`}
                    >
                      <p className="text-xs font-semibold text-slate-900">{n.title}</p>
                      <p className="mt-0.5 text-[11px] text-slate-500 line-clamp-2">{n.message}</p>
                      <p className="mt-1 text-[10px] text-slate-400">
                        {new Date(n.createdAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}
                      </p>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}
        </div>

        {/* Profile + session menu */}
        <div ref={menuRef} className="relative">
          <button
            onClick={() => setMenuOpen((open) => !open)}
            aria-label="Account menu"
            className="flex items-center gap-2 rounded-full border border-slate-200 bg-white py-0.5 pl-1 pr-2.5 shadow-sm transition hover:border-slate-300"
          >
            {avatarUrl ? (
              <img
                src={avatarUrl}
                alt=""
                className="h-6 w-6 rounded-full object-cover ring-1 ring-slate-200"
              />
            ) : (
              <span className="grid h-6 w-6 place-items-center rounded-full bg-slate-900 text-[10px] font-bold text-white">
                {initials || 'U'}
              </span>
            )}
            <span className="hidden max-w-[8rem] truncate text-[13px] font-medium text-slate-700 sm:block">
              {displayName}
            </span>
            <ChevronDown size={13} className="text-slate-400" />
          </button>

          {menuOpen && (
            <div className="absolute right-0 top-full z-30 mt-1.5 w-52 overflow-hidden rounded-xl border border-slate-200/90 bg-white shadow-[0_12px_32px_-8px_rgba(15,23,42,0.16)]">
              <div className="border-b border-slate-100 px-3.5 py-2.5">
                <p className="truncate text-[13px] font-semibold text-slate-900">{displayName}</p>
                <p className="truncate text-[11px] text-slate-400">{user?.email}</p>
              </div>
              <div className="py-1">
                <Link
                  to="/employee/profile"
                  onClick={() => setMenuOpen(false)}
                  className="flex w-full items-center gap-2.5 px-3.5 py-2 text-[13px] text-slate-600 transition hover:bg-slate-50"
                >
                  <UserRound size={15} className="text-slate-400" /> Profile
                </Link>
                {!isPersonalView && (
                  <Link
                    to="/super-admin/settings"
                    onClick={() => setMenuOpen(false)}
                    className="flex w-full items-center gap-2.5 px-3.5 py-2 text-[13px] text-slate-600 transition hover:bg-slate-50"
                  >
                    <Settings size={15} className="text-slate-400" /> Settings
                  </Link>
                )}
              </div>
              <div className="border-t border-slate-100 py-1">
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    logout();
                  }}
                  className="flex w-full items-center gap-2.5 px-3.5 py-2 text-[13px] font-medium text-red-600 transition hover:bg-red-50/60"
                >
                  <LogOut size={15} /> Sign out
                </button>
              </div>
            </div>
          )}
        </div>

        {actions && <div className="ml-1 flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
    </header>
  );
}
