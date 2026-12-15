import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { AuthState } from '../../../shared/types';
import { api, onUnauthorized } from './api';
import { clearResourceCache } from './hooks';
import { live } from './live';

interface SessionValue {
  auth: AuthState | null;
  error: unknown;
  /** Re-read /api/auth/state (after a network error, or to confirm a sign-in). */
  reload: () => Promise<void>;
  setAuth: (auth: AuthState) => void;
  signOut: () => Promise<void>;
}

const SessionContext = createContext<SessionValue | null>(null);

/** Owns the auth state: loads it once, flips to the sign-in screen when any call answers 401. */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [auth, setAuthState] = useState<AuthState | null>(null);
  const [error, setError] = useState<unknown>(null);

  const reload = useCallback(async () => {
    setError(null);
    try {
      setAuthState(await api.auth.state());
    } catch (err) {
      setError(err);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(
    () =>
      onUnauthorized(() => {
        live.reset();
        clearResourceCache();
        setAuthState((a) => (a ? { ...a, authenticated: false } : a));
      }),
    [],
  );

  const signOut = useCallback(async () => {
    try {
      await api.auth.logout();
    } finally {
      live.reset();
      clearResourceCache();
      setAuthState((a) => (a ? { ...a, authenticated: false } : a));
    }
  }, []);

  const value = useMemo<SessionValue>(
    () => ({ auth, error, reload, setAuth: setAuthState, signOut }),
    [auth, error, reload, signOut],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be used inside <SessionProvider>');
  return ctx;
}
