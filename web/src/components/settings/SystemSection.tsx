import { CircleCheck, Database, HeartPulse, LogOut, RefreshCw, TriangleAlert } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, errorMessage } from '../../lib/api';
import { useAppState } from '../../lib/appState';
import { useSession } from '../../lib/session';
import { toast } from '../../lib/toast';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { useConfirm } from '../ui/ConfirmDialog';
import { Field } from '../ui/Field';
import { PasswordInput } from '../ui/PasswordInput';
import { SectionHeading } from './FormCard';

const MIN_LENGTH = 8;

/** Security and system: password, sign-out, storage and health warnings, version. */
export function SystemSection() {
  return (
    <div className="flex flex-col gap-4">
      <HealthCard />
      <PasswordCard />
      <SessionCard />
    </div>
  );
}

/** Every problem /api/state reports, plus the storage durability check (same rule as Home's card). */
export function healthWarnings(state: { warnings: string[]; storage: { durable: boolean } }): string[] {
  const notes = [...state.warnings];
  if (!state.storage.durable && !notes.some((w) => /durable|ephemeral|storage|wiped|redeploy/i.test(w))) {
    notes.push('Data is stored on a temporary disk and will be lost when the app is redeployed.');
  }
  return notes;
}

function HealthCard() {
  const { state, refresh } = useAppState();
  const [checking, setChecking] = useState(false);
  const [ping, setPing] = useState<{ ok: boolean; ms: number; at: number } | null>(null);
  const warnings = healthWarnings(state);

  const check = async () => {
    setChecking(true);
    const started = performance.now();
    let ok = false;
    try {
      const res = await fetch('/healthz', { cache: 'no-store', credentials: 'same-origin' });
      ok = res.ok;
    } catch {
      ok = false;
    }
    const ms = Math.round(performance.now() - started);
    await refresh();
    setPing({ ok, ms, at: Date.now() });
    setChecking(false);
  };

  return (
    <Card className="flex flex-col gap-4 p-4 sm:p-5" aria-labelledby="health-title">
      <SectionHeading
        id="health-title"
        title="Health"
        description="Problems with how this copy of Rainmaker is set up. Fix these in your Replit Secrets or deployment settings."
        action={
          <Button size="sm" icon={RefreshCw} loading={checking} onClick={() => void check()}>
            Check now
          </Button>
        }
      />
      <div aria-live="polite" className="flex flex-col gap-3">
        {ping ? (
          ping.ok ? (
            <Badge tone="good" icon={HeartPulse} className="w-fit">
              Server answered in {ping.ms} ms
            </Badge>
          ) : (
            <Badge tone="bad" icon={TriangleAlert} className="w-fit">
              The server did not answer the health check
            </Badge>
          )
        ) : null}
        {warnings.length ? (
          <ul className="flex flex-col gap-2">
            {warnings.map((w) => (
              <li key={w} className="flex items-start gap-2.5 rounded-control bg-warn-soft px-3 py-2.5 text-sm text-ink">
                <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
                <span className="min-w-0 break-words">{w}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="flex items-center gap-2 text-sm text-ink-2">
            <CircleCheck className="size-4 text-good" aria-hidden />
            No problems found.
          </p>
        )}
      </div>
      <dl className="grid gap-x-6 gap-y-3 border-t border-line pt-4 text-sm sm:grid-cols-2">
        <Fact label="Storage">
          <span className="inline-flex items-center gap-1.5">
            <Database className="size-4 text-ink-3" aria-hidden />
            {state.storage.kind === 'postgres' ? 'PostgreSQL' : 'Built-in database (PGlite)'}
            {state.storage.durable ? null : <span className="text-warn"> · temporary disk</span>}
          </span>
        </Fact>
        <Fact label="Version">
          {state.appName} {state.version}
        </Fact>
        <Fact label="Public address">
          <span className="break-all">{state.publicBaseUrl || 'Unknown'}</span>
        </Fact>
        <Fact label="Cloud browser">
          {state.browser.mode === 'remote' ? 'Remote browser' : 'Chromium on this server'}
        </Fact>
      </dl>
    </Card>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-ink-3">{label}</dt>
      <dd className="min-w-0 text-ink">{children}</dd>
    </div>
  );
}

interface PasswordErrors {
  current?: string;
  next?: string;
  confirm?: string;
  form?: string;
}

function PasswordCard() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<PasswordErrors>({});
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const found: PasswordErrors = {};
    if (!current) found.current = 'Enter the password you use now.';
    if (next.length < MIN_LENGTH) found.next = `Use at least ${MIN_LENGTH} characters.`;
    else if (next === current) found.next = 'Choose a password different from the current one.';
    else if (confirm !== next) found.confirm = 'The two passwords do not match.';
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    try {
      await api.auth.changePassword({ currentPassword: current, newPassword: next });
      setCurrent('');
      setNext('');
      setConfirm('');
      toast.success('Password changed. Other devices were signed out.');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setErrors({ current: 'That is not your current password.' });
      else setErrors({ form: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="p-4 sm:p-5" aria-labelledby="password-title">
      <form onSubmit={submit} noValidate className="flex flex-col gap-5">
        <SectionHeading
          id="password-title"
          title="Change password"
          description="Changing it signs out every other device. This one stays signed in."
        />
        {/* A hidden username helps password managers update the right entry. */}
        <input type="text" name="username" autoComplete="username" value="owner" readOnly hidden />
        <Field label="Current password" error={errors.current}>
          {(p) => (
            <PasswordInput {...p} name="current-password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
          )}
        </Field>
        <div className="grid gap-5 sm:grid-cols-2">
          <Field label="New password" error={errors.next} hint={`At least ${MIN_LENGTH} characters. A short sentence works well.`}>
            {(p) => <PasswordInput {...p} name="new-password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />}
          </Field>
          <Field label="Repeat the new password" error={errors.confirm}>
            {(p) => (
              <PasswordInput {...p} name="confirm-password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
            )}
          </Field>
        </div>
        {errors.form ? (
          <p role="alert" className="text-sm text-bad">
            {errors.form}
          </p>
        ) : null}
        <div className="flex justify-end">
          <Button type="submit" variant="primary" loading={busy} className="w-full sm:w-auto">
            Change password
          </Button>
        </div>
      </form>
    </Card>
  );
}

function SessionCard() {
  const { signOut } = useSession();
  const { confirm, dialog } = useConfirm();
  const [busy, setBusy] = useState(false);
  return (
    <Card className="flex flex-col gap-4 p-4 sm:p-5" aria-labelledby="session-title">
      <SectionHeading
        id="session-title"
        title="This device"
        description="Signing out does not stop the agent: it keeps working on the server."
        action={
          <Button
            icon={LogOut}
            loading={busy}
            onClick={async () => {
              const ok = await confirm({
                title: 'Sign out?',
                body: 'You will need your password to open the dashboard again on this device. The agent keeps working.',
                confirmLabel: 'Sign out',
                danger: false,
              });
              if (!ok) return;
              setBusy(true);
              await signOut();
            }}
          >
            Sign out
          </Button>
        }
      />
      {dialog}
    </Card>
  );
}
