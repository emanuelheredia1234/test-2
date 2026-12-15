import { LogIn } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import type { AuthState } from '../../../shared/types';
import { api, ApiError, errorMessage } from '../lib/api';
import { useSession } from '../lib/session';
import { AuthLayout, FramedNotice, isFramed } from '../components/setup/AuthLayout';
import { Button } from '../components/ui/Button';
import { Field } from '../components/ui/Field';
import { PasswordInput } from '../components/ui/PasswordInput';

function loginError(err: unknown): string {
  if (err instanceof ApiError && err.status === 401) return 'That password is not right.';
  return errorMessage(err);
}

export function LoginScreen({ auth }: { auth: AuthState }) {
  const { setAuth } = useSession();
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const framed = isFramed();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password) {
      setError('Enter your password.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const next = await api.auth.login({ password });
      if (!next.authenticated) setError('That password is not right.');
      else setAuth(next);
    } catch (err) {
      setError(loginError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthLayout appName={auth.appName}>
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Welcome back</h1>
        <p className="mt-1 text-ink-2">Sign in to see what your agent has been up to.</p>
      </div>
      {framed ? (
        <FramedNotice />
      ) : (
        <form onSubmit={submit} className="flex flex-col gap-4 rounded-card border border-line bg-surface p-5 shadow-card" noValidate>
          <Field label="Password" error={error}>
            {(p) => (
              <PasswordInput
                {...p}
                name="password"
                autoComplete="current-password"
                autoFocus
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            )}
          </Field>
          <Button type="submit" variant="primary" size="lg" icon={LogIn} loading={busy} block>
            Sign in
          </Button>
        </form>
      )}
      <p className="text-sm text-ink-3">
        Forgot it? Set an <code className="rounded bg-surface-2 px-1 font-mono text-[0.85em]">ADMIN_PASSWORD</code> secret
        for the app and restart it; that password always works.
      </p>
    </AuthLayout>
  );
}
