import { CircleAlert, CircleCheck, FlaskConical, Info, Pin, PinOff } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  MODEL_ROLES,
  PROVIDER_IDS,
  type AiSource,
  type AiStatus,
  type AppSettings,
  type ModelInfo,
  type ModelRole,
  type ProviderId,
  type ProviderStatus,
} from '../../../../shared/types';
import { api, errorMessage } from '../../lib/api';
import { useAppState } from '../../lib/appState';
import { formatCount, formatUsd, plural } from '../../lib/format';
import { useResource } from '../../lib/hooks';
import { useLive } from '../../lib/live';
import { toast } from '../../lib/toast';
import { AiSourcePicker } from '../setup/AiSourcePicker';
import { ProviderKeyCard } from '../setup/ProviderKeyCard';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Select } from '../ui/Field';
import { Skeleton } from '../ui/Skeleton';
import { Meter } from '../viz/Meter';
import { SectionHeading } from './FormCard';
import { decodeChoice, effectiveModel, encodeChoice, modelsForRole, pinsFor, providersFor, ROLE_TEXT, SOURCE_TEXT, usageByModel } from './logic';
import { useSettingsData } from './SettingsContext';
import { SpendChart } from './SpendChart';

const USAGE_DAYS = 30;

/**
 * AI and spend: who pays for the AI (own keys or Replit credits, when Replit AI is available), today's spend against
 * the budget, history, per-model costs, provider keys, models per role (for the source in use).
 */
export function AiSection({ settings }: { settings: AppSettings }) {
  const { providers, updateProvider } = useSettingsData();
  const { state } = useAppState();
  const ai = state.ai;
  const source: AiSource = ai?.active ?? 'keys';
  const list = [...(providers.data ?? [])].sort((a, b) => PROVIDER_IDS.indexOf(a.id) - PROVIDER_IDS.indexOf(b.id));
  const view = providersFor(source, list);
  const catalog = useModelCatalog(view, source);
  const replitAvailable = ai?.replit.available === true;
  return (
    <div className="flex flex-col gap-4">
      {ai ? <AiSourceCard ai={ai} /> : null}
      <SpendCard settings={settings} labelOf={catalog.labelOf} />
      <section aria-labelledby="keys-title" className="flex flex-col gap-3">
        <SectionHeading
          id="keys-title"
          title="Provider keys"
          description={
            source === 'replit'
              ? 'The AI runs on Replit credits now. Your own keys stay saved here for when you switch back, and for a job Replit AI cannot do.'
              : 'Rainmaker thinks with your own AI accounts, so each provider bills you directly. One key is enough; more keys give it fallbacks.'
          }
        />
        {list.map((p) => (
          <ProviderKeyCard
            key={p.id}
            provider={p}
            recommended={p.id === 'anthropic'}
            onChange={updateProvider}
            note={replitAvailable ? sourceNote(p, source) : undefined}
            footer={<KeyTest provider={p} />}
          />
        ))}
      </section>
      <ModelRoles settings={settings} providers={view} catalog={catalog} source={source} />
    </div>
  );
}

/** One line on each provider card about the source in use, when both sources exist. */
function sourceNote(p: ProviderStatus, source: AiSource): string | undefined {
  if (source === 'replit') {
    if (p.replit?.available) return p.configured ? 'Runs on Replit credits now; your key is kept.' : 'Runs on Replit credits now.';
    return p.configured ? 'Not offered through Replit AI here; your key is kept for when you switch back.' : undefined;
  }
  return p.configured ? 'Runs on your own key now.' : undefined;
}

/**
 * The switch between Replit credits and the owner's own keys. Without Replit AI Integrations it is one line on how
 * to turn it on (or that it needs Replit).
 */
function AiSourceCard({ ai }: { ai: AiStatus }) {
  const { save } = useSettingsData();
  const { refresh } = useAppState();
  /** The choice being saved, shown at once (the server's answer follows). */
  const [pending, setPending] = useState<AiSource | null>(null);
  if (!ai.replit.available) {
    return (
      <p className="flex items-start gap-1.5 text-sm text-ink-3" data-testid="replit-ai-hint">
        <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
        <span>
          {ai.replit.onReplit
            ? 'To pay for the AI with Replit credits instead of keys, ask Replit Agent to use Replit AI Integrations for Anthropic, OpenAI and Gemini in this app, approve each provider, then republish.'
            : 'Paying for the AI with Replit credits instead of keys is possible when Rainmaker runs on Replit.'}
        </span>
      </p>
    );
  }
  const current = ai.chosen ?? ai.active;
  const change = async (next: AiSource) => {
    if (pending || next === current) return;
    setPending(next);
    try {
      await save({ aiSource: next });
      await refresh();
      toast.success(next === 'replit' ? 'The AI now runs on Replit credits' : 'The AI now runs on your own API keys');
    } catch (err) {
      toast.error(`Could not switch: ${errorMessage(err)}`);
    } finally {
      setPending(null);
    }
  };
  return (
    <Card className="flex flex-col gap-4 p-4 sm:p-5" aria-labelledby="source-title">
      <SectionHeading
        id="source-title"
        title="Who pays for the AI"
        description="Switch at any time. Your own keys stay saved either way, and both count against the same daily budget."
      />
      <AiSourcePicker value={pending ?? current} onChange={(v) => void change(v)} disabled={pending !== null} legend="Pay for the AI with" />
      {ai.notes.length ? (
        <ul className="flex flex-col gap-1.5" aria-label="About the AI in use">
          {ai.notes.map((n) => (
            <li key={n} className="flex items-start gap-1.5 text-sm text-ink-2">
              <Info className="mt-0.5 size-4 shrink-0 text-ink-3" aria-hidden />
              <span>{n}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </Card>
  );
}

interface Catalog {
  models: Partial<Record<ProviderId, ModelInfo[]>>;
  loading: boolean;
  labelOf: (provider: ProviderId | null, model: string | null) => string;
}

/** Models of every configured provider of the source in use (for the role pickers and readable labels). */
function useModelCatalog(providers: readonly ProviderStatus[], source: AiSource): Catalog {
  const configured = providers.filter((p) => p.configured).map((p) => p.id);
  const key = configured.length ? `models:${source}:${configured.join(',')}` : null;
  const res = useResource(key, async (signal) => {
    const entries = await Promise.all(
      configured.map(async (id) => [id, await api.providers.models(id, signal, source).catch(() => [] as ModelInfo[])] as const),
    );
    return Object.fromEntries(entries) as Partial<Record<ProviderId, ModelInfo[]>>;
  });
  const models = res.data ?? {};
  const labelOf = (provider: ProviderId | null, model: string | null) => {
    if (!model) return 'Unknown model';
    const found = provider ? models[provider]?.find((m) => m.id === model) : undefined;
    return found?.label ?? model;
  };
  return { models, loading: res.loading, labelOf };
}

function SpendCard({ settings, labelOf }: { settings: AppSettings; labelOf: Catalog['labelOf'] }) {
  const agent = useLive((s) => s.agent);
  const metrics = useResource('settings:spend:14', (signal) => api.metrics({ days: 14 }, signal), { refreshMs: 60_000 });
  const usage = useResource(`settings:usage:${USAGE_DAYS}`, (signal) => api.usage({ days: USAGE_DAYS }, signal), { refreshMs: 60_000 });
  const spent = agent?.spentTodayUsd ?? 0;
  const budget = agent?.dailyBudgetUsd ?? settings.dailyBudgetUsd;
  const byModel = usageByModel(usage.data?.rows ?? []);
  const onReplit = byModel.some((m) => m.billing === 'replit');
  const bySource = usage.data?.bySource;
  const topCost = Math.max(0, ...byModel.map((m) => m.costUsd));
  // Today's bar is still filling up: the live figure is fresher than the last metrics poll, and matches the meter.
  const series = (metrics.data?.series ?? []).map((p, i, all) => (i === all.length - 1 && agent ? { ...p, costUsd: spent } : p));
  const total = series.reduce((sum, p) => sum + (Number.isFinite(p.costUsd) ? p.costUsd : 0), 0);

  return (
    <Card className="flex flex-col gap-5 p-4 sm:p-5" aria-labelledby="spend-title">
      <SectionHeading
        id="spend-title"
        title="Spend"
        description="What the agent's AI cost: billed by your AI providers, or by Replit when it runs on Replit credits. Purchases it makes under the spend allowance are not included."
        action={
          <Link
            to="/settings/autonomy#budget"
            className="inline-flex min-h-9 items-center text-sm font-medium text-accent hover:underline pointer-coarse:min-h-11"
          >
            Change budget
          </Link>
        }
      />
      <Meter label="AI spend today" value={spent} max={budget} valueText={`${formatUsd(spent)} of ${formatUsd(budget)}`} />

      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-semibold text-ink">Last 14 days</h3>
        {metrics.loading ? (
          <Skeleton className="h-40 w-full" />
        ) : metrics.data ? (
          <>
            <p className="text-sm text-ink-3">
              {formatUsd(total)} in total · {formatUsd(total / Math.max(1, series.length))} a day on average
            </p>
            <SpendChart points={series} budget={budget} />
          </>
        ) : (
          <InlineRetry what="the spend history" onRetry={() => void metrics.reload()} error={metrics.error} />
        )}
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold text-ink">
          By model <span className="font-normal text-ink-3">· last {USAGE_DAYS} days</span>
        </h3>
        {usage.loading ? (
          <Skeleton className="h-16 w-full" />
        ) : !usage.data ? (
          <InlineRetry what="the spend by model" onRetry={() => void usage.reload()} error={usage.error} />
        ) : byModel.length === 0 ? (
          <p className="text-sm text-ink-3">No AI calls in the last {USAGE_DAYS} days. Costs show up here once the agent starts working.</p>
        ) : (
          <>
            <ul className="flex flex-col gap-3" aria-label="Spend by model">
              {byModel.slice(0, 6).map((m) => (
                <li key={`${m.provider}:${m.model}:${m.billing}`} className="flex flex-col gap-1">
                  <div className="flex items-baseline justify-between gap-3 text-sm">
                    <span className="min-w-0 truncate text-ink">{labelOf(m.provider, m.model)}</span>
                    <span className="shrink-0 tabular-nums">
                      <span className="font-semibold text-ink">{formatUsd(m.costUsd)}</span>
                      <span className="text-ink-3"> · {plural(m.calls, 'call')}</span>
                    </span>
                  </div>
                  <p className="truncate text-xs text-ink-3">
                    {roleList(m.roles)} · {formatCount(m.tokens)} tokens
                    {onReplit ? ` · ${SOURCE_TEXT[m.billing].billing}` : ''}
                  </p>
                  <div className="h-2 w-full rounded-full bg-surface-2" aria-hidden>
                    <div
                      className="h-full rounded-full bg-accent"
                      style={{
                        width: `${topCost > 0 ? Math.max(1.5, (m.costUsd / topCost) * 100) : 0}%`,
                      }}
                    />
                  </div>
                </li>
              ))}
            </ul>
            <p className="text-xs text-ink-3">
              {formatUsd(usage.data.totals.costUsd)} over {plural(usage.data.totals.calls, 'AI call')}
              {byModel.length > 6 ? `, ${plural(byModel.length - 6, 'more model')} not shown` : ''}.
              {bySource && bySource.replit > 0
                ? ` Billed to Replit credits: ${formatUsd(bySource.replit)}; to your own keys: ${formatUsd(bySource.keys)}.`
                : ''}
            </p>
          </>
        )}
      </div>
    </Card>
  );
}

/** "Agent and research" — the jobs a model did, in the words of the Models card. */
function roleList(roles: readonly (ModelRole | '')[]): string {
  const names = roles.map((r, i) => {
    const name = r ? ROLE_TEXT[r].label : 'Other jobs';
    return i === 0 ? name : name.toLowerCase();
  });
  if (names.length <= 1) return names[0] ?? 'Other jobs';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function InlineRetry({ what, error, onRetry }: { what: string; error: unknown; onRetry: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm text-ink-2">
      <CircleAlert className="size-4 text-bad" aria-hidden />
      <span>
        Could not load {what}. {error ? errorMessage(error) : ''}
      </span>
      <Button size="sm" variant="ghost" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

/** "Test" a stored key: asks the provider for its model list through the server. */
function KeyTest({ provider }: { provider: ProviderStatus }) {
  const [state, setState] = useState<{
    busy: boolean;
    result: { ok: boolean; text: string } | null;
  }>({ busy: false, result: null });
  if (!provider.configured) return null;
  const run = async () => {
    setState({ busy: true, result: null });
    try {
      const models = await api.providers.models(provider.id);
      setState({
        busy: false,
        result: models.length
          ? {
              ok: true,
              text: `The key works: ${plural(models.length, 'model')} available.`,
            }
          : {
              ok: false,
              text: 'The key was accepted but no models came back.',
            },
      });
    } catch (err) {
      setState({ busy: false, result: { ok: false, text: errorMessage(err) } });
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line pt-3">
      <Button size="sm" variant="ghost" icon={FlaskConical} loading={state.busy} onClick={() => void run()}>
        Test key
      </Button>
      <p aria-live="polite" className="min-w-0 flex-1 text-sm">
        {state.result ? (
          <span className={state.result.ok ? 'inline-flex items-start gap-1.5 text-good' : 'inline-flex items-start gap-1.5 text-bad'}>
            {state.result.ok ? (
              <CircleCheck className="mt-0.5 size-4 shrink-0" aria-hidden />
            ) : (
              <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            )}
            <span className="min-w-0 break-words">{state.result.text}</span>
          </span>
        ) : null}
      </p>
    </div>
  );
}

function ModelRoles({ settings, providers, catalog, source }: { settings: AppSettings; providers: ProviderStatus[]; catalog: Catalog; source: AiSource }) {
  const configured = providers.filter((p) => p.configured);
  return (
    <Card className="flex flex-col gap-4 p-4 sm:p-5" aria-labelledby="models-title">
      <SectionHeading
        id="models-title"
        title="Models"
        description={
          source === 'replit'
            ? 'Running on Replit credits: by default each job uses the best model Replit offers. Pin a model to override it; these pins are kept apart from the ones for your own keys.'
            : 'By default each job uses the best model of the providers you connected. Pin a model to override it.'
        }
      />
      {configured.length === 0 ? (
        <p className="text-sm text-ink-3">{source === 'replit' ? 'Replit AI is not available for any provider right now.' : 'Add a provider key above to choose models.'}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-line">
          {MODEL_ROLES.map((role) => (
            <li key={role} className="py-3 first:pt-0 last:pb-0">
              <RoleRow role={role} settings={settings} providers={providers} catalog={catalog} source={source} />
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function RoleRow({
  role,
  settings,
  providers,
  catalog,
  source,
}: {
  role: ModelRole;
  settings: AppSettings;
  providers: ProviderStatus[];
  catalog: Catalog;
  source: AiSource;
}) {
  const { save } = useSettingsData();
  const [busy, setBusy] = useState(false);
  const pinned = pinsFor(source, settings)[role] ?? null;
  const eff = effectiveModel(role, pinned, providers);
  const selectId = `model-${role}`;
  const value = eff.pinned ? encodeChoice(pinned) : '';
  const configured = providers.filter((p) => p.configured);
  const autoText = eff.choice && !eff.pinned ? `Automatic: ${catalog.labelOf(eff.choice.provider, eff.choice.model)}` : 'Automatic';

  const change = async (next: string) => {
    const choice = decodeChoice(next);
    setBusy(true);
    try {
      // `null` unpins the role: the job goes back to the automatic choice. Pins are per source.
      await save(source === 'replit' ? { replitModels: { [role]: choice } } : { models: { [role]: choice } });
      toast.success(
        choice
          ? `${ROLE_TEXT[role].label}: pinned to ${catalog.labelOf(choice.provider, choice.model)}`
          : `${ROLE_TEXT[role].label}: back to automatic`,
      );
    } catch (err) {
      toast.error(`Could not change the model: ${errorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
      <div className="min-w-0 flex-1">
        <label htmlFor={selectId} className="flex items-center gap-2 font-medium text-ink">
          {ROLE_TEXT[role].label}
          {eff.pinned ? (
            <Badge tone="accent" icon={Pin}>
              Pinned
            </Badge>
          ) : null}
        </label>
        <p className="text-sm text-ink-3">{ROLE_TEXT[role].body}</p>
        {eff.ignoredPin && pinned ? (
          <p className="mt-1 flex items-start gap-1.5 text-sm text-warn">
            <PinOff className="mt-0.5 size-4 shrink-0" aria-hidden />
            {source === 'replit'
              ? `Pinned to ${pinned.model}, but Replit AI is not available for that provider, so it runs automatically.`
              : `Pinned to ${pinned.model}, but that provider has no key, so it runs automatically.`}
          </p>
        ) : null}
        {!eff.choice ? <p className="mt-1 text-sm text-warn">None of your providers can do this job yet.</p> : null}
      </div>
      <div className="sm:w-72">
        <Select id={selectId} value={value} disabled={busy} aria-busy={busy || undefined} onChange={(e) => void change(e.target.value)}>
          <option value="">{autoText}</option>
          {configured.map((p) => {
            const models = modelsForRole(role, catalog.models[p.id] ?? []);
            const fallback = p.defaults[role];
            const options = models.length ? models : fallback ? [{ id: fallback, label: fallback } as ModelInfo] : [];
            if (!options.length) return null;
            return (
              <optgroup key={p.id} label={p.label}>
                {options.map((m) => (
                  <option key={m.id} value={encodeChoice({ provider: p.id, model: m.id })}>
                    {m.label}
                    {m.id === p.defaults[role] ? ' (default)' : ''}
                  </option>
                ))}
              </optgroup>
            );
          })}
          {eff.pinned &&
          pinned &&
          !(catalog.models[pinned.provider] ?? []).some((m) => m.id === pinned.model) &&
          pinned.model !== providers.find((p) => p.id === pinned.provider)?.defaults[role] ? (
            <option value={value}>{pinned.model}</option>
          ) : null}
        </Select>
      </div>
    </div>
  );
}
