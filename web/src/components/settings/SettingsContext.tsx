import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';
import type { AppSettings, ProviderStatus } from '../../../../shared/types';
import { api, errorMessage, type SettingsPatch } from '../../lib/api';
import { useAppState } from '../../lib/appState';
import { useResource, type Resource } from '../../lib/hooks';
import { live } from '../../lib/live';
import { toast } from '../../lib/toast';

interface SettingsData {
  settings: Resource<AppSettings>;
  providers: Resource<ProviderStatus[]>;
  /** PATCH /api/settings; returns the stored settings, or throws with a readable message. */
  save: (patch: SettingsPatch) => Promise<AppSettings>;
  /** Replace one provider's status after a key change, and refresh the app state that depends on it. */
  updateProvider: (next: ProviderStatus) => void;
}

const SettingsContext = createContext<SettingsData | null>(null);

/** Loads /api/settings and /api/providers once for every Settings sub-screen. */
export function SettingsProvider({ children }: { children: ReactNode }) {
  const { state, refresh } = useAppState();
  const settings = useResource('settings', (signal) => api.settings.get(signal));
  const providers = useResource('providers', (signal) => api.providers.list(signal));
  const { mutate: mutateSettings } = settings;
  const { mutate: mutateProviders, data: providerList } = providers;

  const save = useCallback(
    async (patch: SettingsPatch) => {
      const next = await api.settings.patch(patch);
      mutateSettings(next);
      // The budget shows in the status hero and top bar; reflect it before the next status event arrives.
      const agent = live.getSnapshot().agent;
      if (agent && agent.dailyBudgetUsd !== next.dailyBudgetUsd) live.setAgent({ ...agent, dailyBudgetUsd: next.dailyBudgetUsd });
      return next;
    },
    [mutateSettings],
  );

  const updateProvider = useCallback(
    (next: ProviderStatus) => {
      mutateProviders((list) => (list ?? state.providers).map((p) => (p.id === next.id ? next : p)));
      void refresh();
    },
    [mutateProviders, refresh, state.providers],
  );

  // Until /api/providers answers, the list from /api/state is good enough to render.
  const providersWithFallback = useMemo<Resource<ProviderStatus[]>>(
    () => (providerList ? providers : { ...providers, data: state.providers, loading: false }),
    [providers, providerList, state.providers],
  );

  const value = useMemo<SettingsData>(
    () => ({ settings, providers: providersWithFallback, save, updateProvider }),
    [settings, providersWithFallback, save, updateProvider],
  );
  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export function useSettingsData(): SettingsData {
  const ctx = useContext(SettingsContext);
  if (!ctx) throw new Error('useSettingsData must be used inside <SettingsProvider>');
  return ctx;
}

/** Runs a settings save for a form: busy flag handled by the caller, success toast, readable inline error. */
export async function saveWith(
  save: SettingsData['save'],
  patch: SettingsPatch,
  success: string,
): Promise<{ ok: true; settings: AppSettings } | { ok: false; error: string }> {
  try {
    const settings = await save(patch);
    toast.success(success);
    return { ok: true, settings };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}
