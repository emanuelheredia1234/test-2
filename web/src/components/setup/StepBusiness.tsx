import { ArrowLeft, Rocket } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import type { AutonomyMode } from '../../../../shared/types';
import { api, errorMessage } from '../../lib/api';
import { useAppState } from '../../lib/appState';
import { SETUP_SKIPPED_KEY } from '../../lib/setup';
import { isEmail } from '../../lib/url';
import { Button } from '../ui/Button';
import { Field, TextInput } from '../ui/Field';
import { SkeletonLines } from '../ui/Skeleton';
import { AutonomyPicker } from './AutonomyPicker';
import { StepFrame } from './StepFrame';

interface Errors {
  business?: string;
  email?: string;
  budget?: string;
  form?: string;
}

/** Step 4: who the agent works for, how independent it is, today's budget → Start. */
export function StepBusiness({ onDone, onBack }: { onDone: () => void; onBack?: () => void }) {
  const { state, refresh } = useAppState();
  const [loaded, setLoaded] = useState(false);
  const [businessName, setBusinessName] = useState('');
  const [email, setEmail] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [autonomy, setAutonomy] = useState<AutonomyMode>('balanced');
  const [budget, setBudget] = useState('10');
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState<'start' | 'later' | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    api.settings
      .get(controller.signal)
      .then((s) => {
        setBusinessName(s.business.businessName);
        setEmail(s.business.email);
        setOwnerName(s.business.ownerName);
        setAutonomy(s.autonomy);
        setBudget(String(s.dailyBudgetUsd));
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
    return () => controller.abort();
  }, []);

  const save = async (mode: 'start' | 'later') => {
    const next: Errors = {};
    if (!businessName.trim()) next.business = 'Add the name the agent should use for your business.';
    if (!isEmail(email)) next.email = 'Add an e-mail address the agent may use.';
    const budgetUsd = Number(budget.replace(',', '.'));
    if (!Number.isFinite(budgetUsd) || budgetUsd < 0.5 || budgetUsd > 10_000) next.budget = 'Use an amount between $0.50 and $10,000.';
    setErrors(next);
    if (Object.keys(next).length) return;
    setBusy(mode);
    try {
      await api.settings.patch({
        autonomy,
        dailyBudgetUsd: budgetUsd,
        business: { businessName: businessName.trim(), email: email.trim(), ownerName: ownerName.trim() },
      });
      if (mode === 'start') {
        for (const c of state.campaigns.filter((x) => x.status === 'draft')) {
          await api.campaigns.update(c.id, { status: 'active' });
        }
        await api.agent.enable();
        try {
          localStorage.removeItem(SETUP_SKIPPED_KEY);
        } catch {
          // storage blocked
        }
      } else {
        try {
          localStorage.setItem(SETUP_SKIPPED_KEY, '1');
        } catch {
          // storage blocked
        }
      }
      await refresh();
      onDone();
    } catch (err) {
      setErrors({ form: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void save('start');
  };

  return (
    <StepFrame
      step="business"
      title="Who does it work for?"
      intro="The agent always acts as your real business. It uses these details when it signs up for services or contacts people for you."
    >
      {!loaded ? (
        <div className="rounded-card border border-line bg-surface p-5">
          <SkeletonLines lines={6} />
        </div>
      ) : (
        <form onSubmit={submit} className="flex flex-col gap-5 rounded-card border border-line bg-surface p-5 shadow-card" noValidate>
          <Field label="Business name" error={errors.business}>
            {(p) => (
              <TextInput {...p} autoComplete="organization" value={businessName} onChange={(e) => setBusinessName(e.target.value)} />
            )}
          </Field>
          <Field label="Contact e-mail it may use" error={errors.email} hint="For sign-ups and replies. Use an address you check.">
            {(p) => (
              <TextInput
                {...p}
                type="email"
                inputMode="email"
                autoComplete="email"
                autoCapitalize="off"
                spellCheck={false}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            )}
          </Field>
          <Field label="Your name" optional>
            {(p) => <TextInput {...p} autoComplete="name" value={ownerName} onChange={(e) => setOwnerName(e.target.value)} />}
          </Field>
          <AutonomyPicker value={autonomy} onChange={setAutonomy} />
          <Field
            label="Daily AI budget (USD)"
            error={errors.budget}
            hint="A hard cap on what the agent spends on AI each day. It rests until tomorrow when it is reached."
          >
            {(p) => (
              <div className="relative">
                <span className="pointer-events-none absolute inset-y-0 left-3.5 grid place-items-center text-ink-3">$</span>
                <TextInput
                  {...p}
                  inputMode="decimal"
                  value={budget}
                  onChange={(e) => setBudget(e.target.value)}
                  className="pl-7"
                />
              </div>
            )}
          </Field>
          {errors.form ? (
            <p role="alert" className="text-sm text-bad">
              {errors.form}
            </p>
          ) : null}
          <div className="flex flex-col gap-2">
            <div className="flex gap-2">
              {onBack ? (
                <Button variant="ghost" icon={ArrowLeft} onClick={onBack} size="lg" disabled={busy !== null}>
                  Back
                </Button>
              ) : null}
              <Button type="submit" variant="primary" size="lg" icon={Rocket} loading={busy === 'start'} disabled={busy !== null} className="flex-1">
                Start selling
              </Button>
            </div>
            <Button variant="ghost" onClick={() => void save('later')} loading={busy === 'later'} disabled={busy !== null}>
              Save and start later
            </Button>
          </div>
        </form>
      )}
    </StepFrame>
  );
}
