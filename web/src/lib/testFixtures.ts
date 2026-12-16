import type { AgentEvent, AgentStatus, AppState, BrowserStatus, Campaign, ProviderStatus } from '../../../shared/types';

/** Builders for unit tests (imported only by *.test.ts files, never by the app). */

export function event(id: number, type = 'step', data: Record<string, unknown> = {}): AgentEvent {
  return {
    id,
    ts: new Date(Date.UTC(2026, 0, 1, 12, 0, id)).toISOString(),
    type,
    level: 'info',
    campaignId: null,
    runId: null,
    title: `${type} ${id}`,
    data,
  };
}

export function agentStatus(over: Partial<AgentStatus> = {}): AgentStatus {
  return {
    phase: 'working',
    detail: 'Writing a post',
    enabled: true,
    currentRun: null,
    currentTask: null,
    control: 'agent',
    spentTodayUsd: 0.5,
    dailyBudgetUsd: 5,
    nextWakeAt: null,
    lastError: null,
    openHelp: 1,
    ...over,
  };
}

export function browserStatus(over: Partial<BrowserStatus> = {}): BrowserStatus {
  return {
    running: true,
    mode: 'local',
    control: 'agent',
    url: 'https://example.com/',
    title: 'Example',
    tabs: [{ id: 't1', title: 'Example', url: 'https://example.com/', active: true }],
    viewport: { width: 1280, height: 800 },
    viewers: 1,
    lastError: null,
    stateSavedAt: null,
    ...over,
  };
}

export function provider(configured: boolean): ProviderStatus {
  return {
    id: 'anthropic',
    label: 'Anthropic',
    configured,
    source: configured ? 'app' : null,
    keyHint: configured ? 'abcd' : null,
    lastError: null,
    defaults: {},
    preference: { agent: 0, fast: 0, research: 1 },
  };
}

export function campaign(status: Campaign['status']): Campaign {
  return {
    id: `cmp_${status}`,
    name: 'Sprout Planner',
    status,
    sourceUrl: null,
    goal: 'Sign up for the trial',
    ctaUrl: null,
    notes: '',
    brief: null,
    strategy: '',
    webhookKey: 'test',
    onboardedAt: null,
    lastReviewAt: null,
    lastLearnAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

export function appState(over: Partial<AppState> = {}): AppState {
  return {
    appName: 'Rainmaker',
    version: 'test',
    publicBaseUrl: 'http://localhost',
    agent: agentStatus(),
    browser: browserStatus(),
    providers: [provider(true)],
    campaigns: [campaign('active')],
    storage: { kind: 'pglite', durable: true },
    warnings: [],
    ...over,
  };
}
