import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';

const CHECK_INTERVAL_MS = 2 * 60 * 1000; // 2 minutes
const MIN_CHECK_GAP_MS = 15 * 1000; // throttle rapid focus/navigation checks
const RELOAD_GUARD_KEY = 'ews_hrms_reloaded_version';

function isUserTyping(): boolean {
  const el = document.activeElement;
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return (el as HTMLElement).isContentEditable === true;
}

async function performCacheBustReload(targetVersion: string) {
  try {
    sessionStorage.setItem(RELOAD_GUARD_KEY, targetVersion);
  } catch {
    // ignore storage errors
  }

  // Clear any Cache Storage entries if present
  try {
    if ('caches' in window) {
      const names = await caches.keys();
      await Promise.all(names.map((n) => caches.delete(n)));
    }
  } catch {
    // ignore cache API errors
  }

  // Navigating with a version query param busts cached index.html even when
  // an upstream proxy or browser has cached the bare route URL.
  const url = new URL(window.location.href);
  url.searchParams.set('_v', targetVersion);
  window.location.replace(url.toString());
}

/**
 * Polls `/version.json` in production and automatically refreshes the app when
 * a newer frontend build is deployed — so non-technical users (e.g. HR Admin)
 * never need to press Ctrl+F5 after a release.
 */
export default function AppVersionWatcher() {
  const location = useLocation();
  const [pendingVersion, setPendingVersion] = useState<string | null>(null);
  const lastCheckAtRef = useRef<number>(0);

  // Strip temporary `_v` cache-bust param from the address bar after reload.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.has('_v')) {
      url.searchParams.delete('_v');
      window.history.replaceState({}, '', url.pathname + url.search + url.hash);
    }
  }, []);

  useEffect(() => {
    const currentVersion = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';
    if (!import.meta.env.PROD || currentVersion === 'dev') return;

    let cancelled = false;

    const checkVersion = async (force = false) => {
      if (cancelled || document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (!force && now - lastCheckAtRef.current < MIN_CHECK_GAP_MS) return;
      lastCheckAtRef.current = now;

      try {
        const res = await fetch(`/version.json?t=${now}`, {
          cache: 'no-store',
          headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
        });
        if (!res.ok) return;
        const data = (await res.json()) as { version?: string };
        const remoteVersion = data?.version ? String(data.version) : '';
        if (!remoteVersion || remoteVersion === currentVersion) return;

        let alreadyReloadedFor = '';
        try {
          alreadyReloadedFor = sessionStorage.getItem(RELOAD_GUARD_KEY) || '';
        } catch {
          // ignore
        }

        // If we haven't already reloaded for this version and the user isn't
        // actively typing in a form field, refresh automatically.
        if (alreadyReloadedFor !== remoteVersion && !isUserTyping()) {
          void performCacheBustReload(remoteVersion);
          return;
        }

        // Otherwise show a non-intrusive banner so they can refresh safely.
        if (!cancelled) {
          setPendingVersion(remoteVersion);
        }
      } catch {
        // Offline or transient network blip — ignore and retry next cycle.
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void checkVersion(false);
      }
    };
    const handleFocus = () => {
      void checkVersion(false);
    };
    const handlePreloadError = () => {
      void performCacheBustReload(String(Date.now()));
    };

    const initialTimer = window.setTimeout(() => void checkVersion(false), 2000);
    const interval = window.setInterval(() => void checkVersion(false), CHECK_INTERVAL_MS);

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('vite:preloadError', handlePreloadError);

    return () => {
      cancelled = true;
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('vite:preloadError', handlePreloadError);
    };
  }, [location.pathname]);

  if (!pendingVersion) return null;

  return (
    <div
      role="status"
      className="fixed bottom-4 right-4 z-[9999] flex items-center gap-3 rounded-xl border border-cyan-200 bg-slate-900 px-4 py-3 text-[13px] text-white shadow-lg"
    >
      <span>A new HRMS update is ready.</span>
      <button
        type="button"
        onClick={() => void performCacheBustReload(pendingVersion)}
        className="rounded-lg bg-cyan-500 px-3 py-1 text-[12px] font-semibold text-white hover:bg-cyan-400 transition"
      >
        Refresh now
      </button>
    </div>
  );
}
