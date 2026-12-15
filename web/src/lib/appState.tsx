import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { AppState, Campaign } from '../../../shared/types';
import { api } from './api';
import { live } from './live';

const CAMPAIGN_KEY = 'rm.campaign';

interface AppStateValue {
  state: AppState;
  refresh: () => Promise<AppState | null>;
  /** Replace one campaign locally after an edit (no refetch needed). */
  upsertCampaign: (campaign: Campaign) => void;
  /** The product the dashboard is focused on (chat, metrics); null when there is none. */
  campaign: Campaign | null;
  setCampaignId: (id: string) => void;
}

const AppStateContext = createContext<AppStateValue | null>(null);

function readStoredCampaign(): string | null {
  try {
    return localStorage.getItem(CAMPAIGN_KEY);
  } catch {
    return null;
  }
}

/** Default focus: the stored choice if it still exists, else the first active, else the first non-archived. */
export function pickCampaign(campaigns: readonly Campaign[], storedId: string | null): Campaign | null {
  return (
    campaigns.find((c) => c.id === storedId) ??
    campaigns.find((c) => c.status === 'active') ??
    campaigns.find((c) => c.status !== 'archived') ??
    campaigns[0] ??
    null
  );
}

/** Holds /api/state for the signed-in app and seeds the live store with its agent/browser status. */
export function AppStateProvider({ initial, children }: { initial: AppState; children: ReactNode }) {
  const [state, setState] = useState<AppState>(initial);
  const [campaignId, setCampaignIdState] = useState<string | null>(readStoredCampaign);

  useEffect(() => {
    live.hydrate({ agent: initial.agent, browser: initial.browser });
  }, [initial]);

  const refresh = useCallback(async () => {
    try {
      const next = await api.state();
      setState(next);
      live.hydrate({ agent: next.agent, browser: next.browser });
      return next;
    } catch {
      return null;
    }
  }, []);

  const upsertCampaign = useCallback((campaign: Campaign) => {
    setState((s) => {
      const exists = s.campaigns.some((c) => c.id === campaign.id);
      return {
        ...s,
        campaigns: exists ? s.campaigns.map((c) => (c.id === campaign.id ? campaign : c)) : [...s.campaigns, campaign],
      };
    });
  }, []);

  const setCampaignId = useCallback((id: string) => {
    setCampaignIdState(id);
    try {
      localStorage.setItem(CAMPAIGN_KEY, id);
    } catch {
      // storage blocked: the choice lasts for this visit
    }
  }, []);

  const campaign = useMemo(() => pickCampaign(state.campaigns, campaignId), [state.campaigns, campaignId]);

  const value = useMemo<AppStateValue>(
    () => ({ state, refresh, upsertCampaign, campaign, setCampaignId }),
    [state, refresh, upsertCampaign, campaign, setCampaignId],
  );
  return <AppStateContext.Provider value={value}>{children}</AppStateContext.Provider>;
}

export function useAppState(): AppStateValue {
  const ctx = useContext(AppStateContext);
  if (!ctx) throw new Error('useAppState must be used inside <AppStateProvider>');
  return ctx;
}
