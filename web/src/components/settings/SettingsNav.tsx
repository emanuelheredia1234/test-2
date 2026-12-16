import { ChevronRight, RefreshCw, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { NavLink } from 'react-router-dom';
import type { AppSettings } from '../../../../shared/types';
import { AUTONOMY_OPTIONS } from '../setup/AutonomyPicker';
import { useAppState } from '../../lib/appState';
import { cx } from '../../lib/cx';
import { formatUsd, hostOf } from '../../lib/format';
import { useLive } from '../../lib/live';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { EmptyState } from '../ui/EmptyState';
import { LoadingRegion, Skeleton } from '../ui/Skeleton';
import { useSettingsData } from './SettingsContext';
import { SETTINGS_SECTIONS, type SettingsSectionId } from './sections';
import { healthWarnings } from '../../lib/health';

/** One-line state per section, so the phone index answers "is everything fine?" at a glance. */
function useSummaries(settings: AppSettings | undefined): Record<SettingsSectionId, { text: string; warn?: boolean }> {
  const { state, campaign } = useAppState();
  const browser = useLive((s) => s.browser);
  const { providers } = useSettingsData();
  const list = providers.data ?? state.providers;
  const connected = list.filter((p) => p.configured).length;
  const warnings = healthWarnings(state).length;
  const autonomy = settings ? AUTONOMY_OPTIONS.find((o) => o.value === settings.autonomy)?.title : undefined;
  return {
    product: campaign ? { text: campaign.name } : { text: 'Nothing to sell yet', warn: true },
    ai:
      state.ai?.active === 'replit'
        ? state.ai.replit.available
          ? { text: 'Runs on Replit credits' }
          : { text: 'Replit AI not available', warn: true }
        : connected
          ? { text: `${connected} of ${list.length} providers connected` }
          : { text: 'No AI key yet', warn: true },
    autonomy: settings ? { text: `${autonomy ?? settings.autonomy} · ${formatUsd(settings.dailyBudgetUsd)} a day` } : { text: '' },
    business: settings
      ? settings.business.businessName
        ? { text: settings.business.businessName }
        : { text: 'Not filled in', warn: true }
      : { text: '' },
    accounts: { text: 'Logins and passwords' },
    browser: browser
      ? browser.lastError
        ? { text: 'Has a problem', warn: true }
        : { text: browser.running ? (browser.mode === 'remote' ? 'Remote browser running' : 'Running') : 'Not started' }
      : { text: '' },
    notifications: settings ? { text: settings.notifyWebhookUrl ? `On · ${hostOf(settings.notifyWebhookUrl)}` : 'Off' } : { text: '' },
    system: warnings ? { text: `${warnings} ${warnings === 1 ? 'thing' : 'things'} worth fixing`, warn: true } : { text: `Version ${state.version}` },
  };
}

/** Section list: the whole phone index, or the left column on wide screens. */
export function SettingsNav({ compact }: { compact?: boolean }) {
  const { settings } = useSettingsData();
  const summaries = useSummaries(settings.data);
  return (
    <nav aria-label="Settings sections">
      <ul className={cx(compact ? 'flex flex-col gap-0.5' : 'divide-y divide-line')}>
        {SETTINGS_SECTIONS.map((s) => {
          const Icon = s.icon;
          const sum = summaries[s.id];
          return (
            <li key={s.id}>
              <NavLink
                to={`/settings/${s.id}`}
                className={({ isActive }) =>
                  cx(
                    compact
                      ? 'flex min-h-10 items-center gap-3 rounded-control px-3 text-[0.9375rem] font-medium transition-colors'
                      : 'flex min-h-16 items-center gap-3.5 px-4 py-3 hover:bg-surface-2',
                    compact && (isActive ? 'bg-accent-soft text-accent' : 'text-ink-2 hover:bg-surface-2 hover:text-ink'),
                  )
                }
              >
                {compact ? (
                  <>
                    <Icon className="size-[1.125rem] shrink-0" aria-hidden />
                    <span className="min-w-0 flex-1 truncate">{s.label}</span>
                    {sum.warn ? (
                      <TriangleAlert className="size-4 shrink-0 text-warn" aria-label="Needs attention" />
                    ) : null}
                  </>
                ) : (
                  <>
                    <span className="grid size-10 shrink-0 place-items-center rounded-full bg-accent-soft text-accent">
                      <Icon className="size-5" aria-hidden />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block font-semibold text-ink">{s.label}</span>
                      <span className={cx('flex items-center gap-1 truncate text-sm', sum.warn ? 'text-warn' : 'text-ink-3')}>
                        {sum.warn ? <TriangleAlert className="size-3.5 shrink-0" aria-hidden /> : null}
                        <span className="truncate">{sum.text || s.description}</span>
                      </span>
                    </span>
                    <ChevronRight className="size-5 shrink-0 text-ink-3" aria-hidden />
                  </>
                )}
              </NavLink>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/** Shared loading / error frame for sections that need /api/settings. */
export function WithSettings({ children }: { children: (settings: AppSettings) => ReactNode }) {
  const { settings } = useSettingsData();
  if (settings.data) return <>{children(settings.data)}</>;
  if (settings.error) {
    return (
      <Card>
        <EmptyState
          icon={TriangleAlert}
          title="Could not load your settings"
          action={
            <Button icon={RefreshCw} onClick={() => void settings.reload()}>
              Try again
            </Button>
          }
        >
          Check your connection, then try again.
        </EmptyState>
      </Card>
    );
  }
  return (
    <LoadingRegion label="Loading settings">
      <div className="flex flex-col gap-4">
        <Skeleton className="h-64 w-full rounded-card" />
        <Skeleton className="h-40 w-full rounded-card" />
      </div>
    </LoadingRegion>
  );
}
