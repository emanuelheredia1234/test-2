import { useState, type FormEvent } from 'react';
import type { AuthState } from '../../../../shared/types';
import { api, ApiError, errorMessage } from '../../lib/api';
import { useSession } from '../../lib/session';
import { Button } from '../ui/Button';
import { Field, TextInput } from '../ui/Field';
import { PasswordInput } from '../ui/PasswordInput';
import { FramedNotice, isFramed } from './AuthLayout';
import { StepFrame } from './StepFrame';

const MIN_LENGTH = 8;

/** Step 1: create the owner password (with the one-time code from the server log when required). */
export function StepPassword({ auth }: { auth: AuthState }) {
  const { setAuth } = useSession();
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<{ code?: string; password?: string; confirm?: string; form?: string }>({});
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const next: typeof errors = {};
    if (auth.setupCodeRequired && !code.trim()) next.code = 'Enter the setup code from the server log.';
    if (password.length < MIN_LENGTH) next.password = `Use at least ${MIN_LENGTH} characters.`;
    else if (confirm !== password) next.confirm = 'The two passwords do not match.';
    setErrors(next);
    if (Object.keys(next).length) return;
    setBusy(true);
    try {
      const result = await api.auth.setup({ password, setupCode: auth.setupCodeRequired ? code.trim() : undefined });
      setAuth(result);
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'invalid_code' || err.status === 401 || err.status === 403)) {
        setErrors({ code: 'That setup code is not right. Copy it again from the server log.' });
      } else {
        setErrors({ form: errorMessage(err) });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <StepFrame
      step="password"
      title="Create your password"
      intro="This password protects your agent, its accounts and your API keys. You will use it to open Rainmaker on any device."
    >
      {isFramed() ? (
        <FramedNotice />
      ) : (
        <form onSubmit={submit} className="flex flex-col gap-4 rounded-card border border-line bg-surface p-5 shadow-card" noValidate>
          {auth.setupCodeRequired ? (
            <Field
              label="One-time setup code"
              error={errors.code}
              hint={
                <>
                  Printed once in the app&rsquo;s server log when it started: on Replit, open the Console (or your
                  deployment&rsquo;s logs) and look for &ldquo;setup code&rdquo;. Prefer a fixed password? Add an{' '}
                  <code className="rounded bg-surface-2 px-1 font-mono text-[0.85em]">ADMIN_PASSWORD</code> secret and
                  restart the app instead.
                </>
              }
            >
              {(p) => (
                <TextInput
                  {...p}
                  name="setup-code"
                  autoComplete="one-time-code"
                  autoCapitalize="off"
                  spellCheck={false}
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  className="font-mono tracking-wider"
                />
              )}
            </Field>
          ) : null}
          <Field label="Password" error={errors.password} hint={`At least ${MIN_LENGTH} characters. A short sentence works well.`}>
            {(p) => (
              <PasswordInput
                {...p}
                name="new-password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            )}
          </Field>
          <Field label="Repeat the password" error={errors.confirm}>
            {(p) => (
              <PasswordInput
                {...p}
                name="confirm-password"
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
              />
            )}
          </Field>
          {errors.form ? (
            <p role="alert" className="text-sm text-bad">
              {errors.form}
            </p>
          ) : null}
          <Button type="submit" variant="primary" size="lg" loading={busy} block>
            Create password
          </Button>
        </form>
      )}
    </StepFrame>
  );
}
