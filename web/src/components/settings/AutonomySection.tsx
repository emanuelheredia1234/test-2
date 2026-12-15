import type { InputHTMLAttributes } from 'react';
import type { AppSettings, AutonomyMode } from '../../../../shared/types';
import { formatUsd } from '../../lib/format';
import { AutonomyPicker } from '../setup/AutonomyPicker';
import { Field, TextArea, TextInput } from '../ui/Field';
import { Segmented } from '../ui/Segmented';
import { Switch } from '../ui/Switch';
import { FormCard } from './FormCard';
import { normalizeDomain, parseAmount, parseLines, parseWholeNumber } from './logic';
import { useSettingsForm } from './useSettingsForm';

/** Autonomy and limits: what it may do without asking, how much it may spend, how hard and how often it works. */
export function AutonomySection({ settings }: { settings: AppSettings }) {
  return (
    <div className="flex flex-col gap-4">
      <IndependenceCard settings={settings} />
      <BudgetCard settings={settings} />
      <LearningCard settings={settings} />
      <BlockedCard settings={settings} />
    </div>
  );
}

function MoneyInput(props: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className="relative">
      <span className="pointer-events-none absolute inset-y-0 left-3.5 grid place-items-center text-ink-3" aria-hidden>
        $
      </span>
      <TextInput inputMode="decimal" autoComplete="off" {...props} className="pl-7" />
    </div>
  );
}

function UnitInput({ unit, ...props }: InputHTMLAttributes<HTMLInputElement> & { unit: string }) {
  return (
    <div className="relative">
      <TextInput inputMode="numeric" autoComplete="off" {...props} className="pr-20" />
      <span className="pointer-events-none absolute inset-y-0 right-3.5 grid place-items-center text-sm text-ink-3" aria-hidden>
        {unit}
      </span>
    </div>
  );
}

function IndependenceCard({ settings }: { settings: AppSettings }) {
  const form = useSettingsForm<{ autonomy: AutonomyMode; allowance: string }>(settings, {
    pick: (s) => ({ autonomy: s.autonomy, allowance: String(s.spendAllowanceUsd) }),
    validate: (d) => ({
      allowance: parseAmount(d.allowance, 0, 100_000) === null ? 'Use an amount between $0 and $100,000 (0 means it always asks).' : undefined,
    }),
    toPatch: (d) => ({ autonomy: d.autonomy, spendAllowanceUsd: parseAmount(d.allowance, 0, 100_000) ?? 0 }),
    success: 'Autonomy saved',
  });
  const allowance = parseAmount(form.draft.allowance, 0, 100_000);
  return (
    <FormCard
      id="independence"
      title="How independent it is"
      description="In every mode it stops and asks you for sign-ins, 2-step codes and human checks (CAPTCHAs)."
      dirty={form.dirty}
      saving={form.saving}
      error={form.error}
      onSubmit={() => void form.submit()}
      onDiscard={form.discard}
    >
      <AutonomyPicker value={form.draft.autonomy} onChange={(v) => form.set('autonomy', v)} name="settings-autonomy" />
      <Field
        label="Spend allowance (USD)"
        error={form.errors.allowance}
        hint={
          allowance === 0
            ? 'Set to $0: it asks you before every purchase or paid ad.'
            : `It may spend up to ${allowance === null ? 'this amount' : formatUsd(allowance)} on purchases or ads without asking. Anything above, it asks first.`
        }
      >
        {(p) => <MoneyInput {...p} value={form.draft.allowance} onChange={(e) => form.set('allowance', e.target.value)} />}
      </Field>
    </FormCard>
  );
}

const EFFORT = [
  { value: 'low', label: 'Light' },
  { value: 'medium', label: 'Normal' },
  { value: 'high', label: 'Thorough' },
] as const;

function BudgetCard({ settings }: { settings: AppSettings }) {
  const form = useSettingsForm<{ budget: string; steps: string; idle: string; effort: AppSettings['effort'] }>(settings, {
    pick: (s) => ({ budget: String(s.dailyBudgetUsd), steps: String(s.maxStepsPerTask), idle: String(s.idleSeconds), effort: s.effort }),
    validate: (d) => ({
      budget: parseAmount(d.budget, 0, 10_000) === null ? 'Use an amount between $0 and $10,000.' : undefined,
      steps: parseWholeNumber(d.steps, 5, 200) === null ? 'Use a whole number from 5 to 200.' : undefined,
      idle: parseWholeNumber(d.idle, 0, 3600) === null ? 'Use a whole number of seconds from 0 to 3,600.' : undefined,
    }),
    toPatch: (d) => ({
      dailyBudgetUsd: parseAmount(d.budget, 0, 10_000) ?? settings.dailyBudgetUsd,
      maxStepsPerTask: parseWholeNumber(d.steps, 5, 200) ?? settings.maxStepsPerTask,
      idleSeconds: parseWholeNumber(d.idle, 0, 3600) ?? settings.idleSeconds,
      effort: d.effort,
    }),
    success: 'Budget and pace saved',
  });
  const budget = parseAmount(form.draft.budget, 0, 10_000);
  return (
    <FormCard
      id="budget"
      title="Budget and pace"
      description="What it may spend on AI each day and how long it may work on one task."
      dirty={form.dirty}
      saving={form.saving}
      error={form.error}
      onSubmit={() => void form.submit()}
      onDiscard={form.discard}
    >
      <div className="grid gap-5 sm:grid-cols-2">
        <Field
          label="Daily AI budget (USD)"
          error={form.errors.budget}
          hint={
            budget === 0
              ? 'At $0 it does no AI work at all.'
              : 'A hard cap on what the agent spends on AI each day. It rests until tomorrow when it is reached.'
          }
        >
          {(p) => <MoneyInput {...p} value={form.draft.budget} onChange={(e) => form.set('budget', e.target.value)} />}
        </Field>
        <Field
          label="Most steps per task"
          error={form.errors.steps}
          hint="A step is one look at the page and one action. When a task needs more, it stops and plans again."
        >
          {(p) => <UnitInput {...p} unit="steps" value={form.draft.steps} onChange={(e) => form.set('steps', e.target.value)} />}
        </Field>
        <Field label="Pause between runs" error={form.errors.idle} hint="Rest between two tasks. 0 starts the next one right away.">
          {(p) => <UnitInput {...p} unit="seconds" value={form.draft.idle} onChange={(e) => form.set('idle', e.target.value)} />}
        </Field>
        <div className="flex flex-col gap-1.5">
          <p className="text-sm font-medium text-ink">
            How hard it thinks
          </p>
          <Segmented
            label="How hard it thinks"
            value={form.draft.effort}
            options={EFFORT}
            onChange={(v) => form.set('effort', v)}
            className="w-full"
          />
          <p className="text-sm text-ink-3">Thorough plans more carefully per step; it is slower and costs more.</p>
        </div>
      </div>
    </FormCard>
  );
}

function LearningCard({ settings }: { settings: AppSettings }) {
  const form = useSettingsForm<{ learning: boolean; learnHours: string; reviewHours: string }>(settings, {
    pick: (s) => ({ learning: s.learning.enabled, learnHours: String(s.learning.everyHours), reviewHours: String(s.review.everyHours) }),
    validate: (d) => ({
      learnHours: d.learning && parseAmount(d.learnHours, 1, 720) === null ? 'Use a number of hours from 1 to 720.' : undefined,
      reviewHours: parseAmount(d.reviewHours, 1, 720) === null ? 'Use a number of hours from 1 to 720.' : undefined,
    }),
    toPatch: (d) => ({
      learning: { enabled: d.learning, everyHours: parseAmount(d.learnHours, 1, 720) ?? settings.learning.everyHours },
      review: { everyHours: parseAmount(d.reviewHours, 1, 720) ?? settings.review.everyHours },
    }),
    success: 'Learning schedule saved',
  });
  return (
    <FormCard
      id="learning"
      title="Learning and reviews"
      description="How often it steps back to study selling and to rewrite its strategy from its results."
      dirty={form.dirty}
      saving={form.saving}
      error={form.error}
      onSubmit={() => void form.submit()}
      onDiscard={form.discard}
    >
      <Switch
        checked={form.draft.learning}
        onChange={(v) => form.set('learning', v)}
        label="Learning sprints"
        description="Studies books, videos and articles about selling and saves what works to its playbook."
        className="w-full justify-between"
      />
      <div className="grid gap-5 sm:grid-cols-2">
        <Field label="Learn every" error={form.errors.learnHours}>
          {(p) => (
            <UnitInput
              {...p}
              unit="hours"
              inputMode="decimal"
              disabled={!form.draft.learning}
              value={form.draft.learnHours}
              onChange={(e) => form.set('learnHours', e.target.value)}
            />
          )}
        </Field>
        <Field label="Review the strategy every" error={form.errors.reviewHours}>
          {(p) => (
            <UnitInput
              {...p}
              unit="hours"
              inputMode="decimal"
              value={form.draft.reviewHours}
              onChange={(e) => form.set('reviewHours', e.target.value)}
            />
          )}
        </Field>
      </div>
    </FormCard>
  );
}

function BlockedCard({ settings }: { settings: AppSettings }) {
  const form = useSettingsForm<{ text: string }>(settings, {
    pick: (s) => ({ text: s.blockedDomains.join('\n') }),
    validate: (d) => {
      const bad = parseLines(d.text).filter((line) => !normalizeDomain(line));
      return { text: bad.length ? `Not a site address: ${bad.slice(0, 3).join(', ')}${bad.length > 3 ? '…' : ''}` : undefined };
    },
    toPatch: (d) => ({ blockedDomains: [...new Set(parseLines(d.text).map((l) => normalizeDomain(l) ?? l))] }),
    success: 'Blocked sites saved',
  });
  const count = parseLines(form.draft.text).length;
  return (
    <FormCard
      id="blocked"
      title="Sites it must never open"
      description="Your competitors, places you do not want your brand, anything off-limits. A site also blocks its subdomains."
      dirty={form.dirty}
      saving={form.saving}
      error={form.error}
      onSubmit={() => void form.submit()}
      onDiscard={form.discard}
    >
      <Field
        label="Blocked sites"
        optional
        error={form.errors.text}
        hint={count ? `One per line · ${count} ${count === 1 ? 'site' : 'sites'}` : 'One per line, e.g. competitor.com'}
      >
        {(p) => (
          <TextArea
            {...p}
            rows={4}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder={'competitor.com\nexample-forum.com'}
            className="font-mono text-[0.9375rem]"
            value={form.draft.text}
            onChange={(e) => form.set('text', e.target.value)}
          />
        )}
      </Field>
    </FormCard>
  );
}
