import { useState, useCallback, useEffect, ReactNode, createContext, useContext } from 'react';
import { authService } from '../services/auth.service';
import { avatarService, AvatarRecord } from '../services/avatar.service';

export interface User {
  id: string;
  email: string;
  role: 'SUPER_ADMIN' | 'HR_ADMIN' | 'EMPLOYEE';
  profile: Record<string, unknown>;
}

const SESSION_KEY = 'ews_session';
const HR_VIEW_MODE_KEY = 'ews_hr_view_mode';

export type HrViewMode = 'HR_ADMIN' | 'PERSONAL';

function getStoredHrViewMode(): HrViewMode {
  try {
    return sessionStorage.getItem(HR_VIEW_MODE_KEY) === 'PERSONAL' ? 'PERSONAL' : 'HR_ADMIN';
  } catch {
    return 'HR_ADMIN';
  }
}

// Marks this browser as holding an active session. localStorage is shared across
// tabs, so a second tab cannot silently create a second session for the same user.
const LOCK_KEY = 'ews_session_lock';

// Set when a session is ended by idle timeout, so the login page can explain why.
export const IDLE_REASON_KEY = 'ews_idle_reason';

// Sessions idle for longer than this are logged out automatically.
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;

interface SessionData {
  user: User;
  accessToken: string;
  refreshToken: string;
  refreshTokenId: string;
}

function getSession(): SessionData | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as SessionData;
  } catch {
    return null;
  }
}

function setSession(session: SessionData): void {
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

function clearSession(): void {
  sessionStorage.removeItem(SESSION_KEY);
}

export interface AuthContextValue {
  user: User | null;
  token: string | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  login: (user: { id: string; email: string; role: string }, accessToken: string, refreshToken: string) => Promise<void>;
  fetchProfile: () => Promise<void>;
  logout: () => Promise<void>;
  // Profile photo (stored in the DB, served via the API — never a static
  // path, so nginx-permission issues are impossible).
  avatarUrl: string | null;
  avatarLoading: boolean;
  setAvatar: (file: File) => Promise<void>;
  removeAvatar: () => Promise<void>;
  // HR Admin view mode: switch between HR Admin console and Personal (Employee) view.
  hrViewMode: HrViewMode;
  setHrViewMode: (mode: HrViewMode) => void;
  isPersonalView: boolean;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(() => getSession()?.user ?? null);
  const [token, setToken] = useState<string | null>(() => getSession()?.accessToken ?? null);
  const [isLoading, setIsLoading] = useState(false);
  const [avatar, setAvatar] = useState<AvatarRecord | null>(null);
  const [avatarLoading, setAvatarLoading] = useState(false);
  const [hrViewMode, setHrViewModeState] = useState<HrViewMode>(() => getStoredHrViewMode());

  const isAuthenticated = !!user && !!token;
  const isPersonalView = user?.role === 'HR_ADMIN' && hrViewMode === 'PERSONAL';

  const setHrViewMode = useCallback((mode: HrViewMode) => {
    setHrViewModeState(mode);
    try {
      sessionStorage.setItem(HR_VIEW_MODE_KEY, mode);
    } catch {
      // ignore storage errors
    }
  }, []);

  // Load the profile photo once the session is known. Failure (no avatar
  // yet, transient network) just leaves the initials fallback in place.
  useEffect(() => {
    if (!isAuthenticated) {
      setAvatar(null);
      return;
    }
    let mounted = true;
    avatarService
      .getMine()
      .then((record) => {
        if (mounted) setAvatar(record);
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [isAuthenticated]);

  const setAvatarFromFile = useCallback(async (file: File) => {
    setAvatarLoading(true);
    try {
      const record = await avatarService.setMine(file);
      setAvatar(record);
    } finally {
      setAvatarLoading(false);
    }
  }, []);

  const removeAvatarAction = useCallback(async () => {
    setAvatarLoading(true);
    try {
      await avatarService.removeMine();
      setAvatar(null);
    } finally {
      setAvatarLoading(false);
    }
  }, []);

  const login = useCallback(async (user: { id: string; email: string; role: string }, accessToken: string, refreshToken: string) => {
    const refreshTokenId = extractTokenId(refreshToken);
    const session: SessionData = {
      // Persist the real user id returned by the login endpoint so a page
      // reload keeps the full session — a blank id only triggers a profile
      // refetch on mount.
      user: { id: user.id, email: user.email, role: user.role as User['role'], profile: {} },
      accessToken,
      refreshToken,
      refreshTokenId,
    };
    setSession(session);
    // Reset to default HR Admin console on fresh sign-in
    setHrViewModeState('HR_ADMIN');
    try { sessionStorage.removeItem(HR_VIEW_MODE_KEY); } catch { /* ignore */ }
    // Claim the device lock for this user.
    localStorage.setItem(LOCK_KEY, user.email);
    setToken(accessToken);
    setUser(session.user);
  }, []);

  const fetchProfile = useCallback(async () => {
    const session = getSession();
    if (!session) return;

    setIsLoading(true);
    try {
      const profile = await authService.getProfile();
      const updatedUser: User = {
        id: profile.id,
        email: profile.email,
        role: profile.role as User['role'],
        profile: profile.profile ?? {},
      };
      const updatedSession: SessionData = {
        ...session,
        user: updatedUser,
      };
      setSession(updatedSession);
      setUser(updatedUser);
    } catch (err) {
      // Only a genuine 401 (token invalid/expired/revoked) ends the session.
      // A transient 5xx or a brief network drop must not log the user out —
      // that is what made logins feel "unstable": any hiccup on /auth/me
      // wiped the session.
      const status = (err as { response?: { status?: number } })?.response?.status;
      if (status === 401 || status === 403) {
        clearSession();
        localStorage.removeItem(LOCK_KEY);
        setUser(null);
        setToken(null);
      }
    } finally {
      setIsLoading(false);
    }
  }, []);

  const logout = useCallback(async () => {
    const session = getSession();
    try {
      if (session?.refreshToken) {
        await authService.logout(session.refreshToken);
      }
    } catch {
      // Best-effort
    } finally {
      clearSession();
      try { sessionStorage.removeItem(HR_VIEW_MODE_KEY); } catch { /* ignore */ }
      localStorage.removeItem(LOCK_KEY);
      setHrViewModeState('HR_ADMIN');
      setUser(null);
      setToken(null);
    }
  }, []);

  // Refresh session on mount if we have token but no user id
  useEffect(() => {
    const session = getSession();
    if (session && session.accessToken && !session.user.id) {
      fetchProfile();
    }
  }, [fetchProfile]);

  // Idle timeout — log out after 30 minutes without interaction.
  useEffect(() => {
    if (!isAuthenticated) return;

    let timer: number | undefined;

    const schedule = () => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        clearSession();
        localStorage.removeItem(LOCK_KEY);
        setUser(null);
        setToken(null);
        sessionStorage.setItem(IDLE_REASON_KEY, 'Your session expired after 30 minutes of inactivity.');
      }, IDLE_TIMEOUT_MS);
    };

    const onActivity = () => schedule();

    const events: (keyof WindowEventMap)[] = ['mousedown', 'keydown', 'scroll', 'touchstart'];
    events.forEach((e) => window.addEventListener(e, onActivity));

    schedule();

    return () => {
      if (timer) window.clearTimeout(timer);
      events.forEach((e) => window.removeEventListener(e, onActivity));
    };
  }, [isAuthenticated]);

  const value: AuthContextValue = {
    user,
    token,
    isAuthenticated,
    isLoading,
    login,
    fetchProfile,
    logout,
    avatarUrl: avatarService.toImageUrl(avatar),
    avatarLoading,
    setAvatar: setAvatarFromFile,
    removeAvatar: removeAvatarAction,
    hrViewMode,
    setHrViewMode,
    isPersonalView,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
}

function extractTokenId(refreshToken: string): string {
  try {
    const payload = JSON.parse(atob(refreshToken.split('.')[1]));
    return payload.tokenId || '';
  } catch {
    return '';
  }
}
