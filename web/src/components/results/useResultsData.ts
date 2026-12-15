import { useEffect, useRef } from 'react';
import type { LandingPage, Lead, MetricsSummary, TrackedLink } from '../../../../shared/types';
import { api } from '../../lib/api';
import { useResource, type Resource } from '../../lib/hooks';
import { useLiveEvent } from '../../lib/live';
import { upsertLead } from './resultsLogic';

function obj(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** Re-runs `fn` once, `ms` after the last call (bursts of live events cause one reload). */
function useDebounced(fn: () => void, ms: number): () => void {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ref = useRef(fn);
  useEffect(() => {
    ref.current = fn;
  });
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  return () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => ref.current(), ms);
  };
}

/** Metrics for one product and range; reloads shortly after a lead, sale or page change arrives live. */
export function useMetrics(campaignId: string | undefined, days: number): Resource<MetricsSummary> {
  // Same cache key shape as Home's KPI row, so the 7-day numbers paint instantly when switching screens.
  const res = useResource<MetricsSummary>(
    `metrics:${campaignId ?? 'all'}:${days}`,
    (signal) => api.metrics({ campaignId, days }, signal),
    { refreshMs: 5 * 60_000 },
  );
  const reload = useDebounced(() => void res.reload(), 1500);
  useLiveEvent(['lead.created', 'conversion', 'page.saved'], (ev) => {
    if (!campaignId || !ev.campaignId || ev.campaignId === campaignId) reload();
  });
  return res;
}

export const LEADS_LIMIT = 1000;

/** The lead inbox (newest first). New leads arrive through the live stream and are added in place. */
export function useLeads(campaignId: string | undefined): Resource<Lead[]> {
  const res = useResource<Lead[]>(
    campaignId ? `leads:${campaignId}` : null,
    (signal) => api.leads.list({ campaignId, limit: LEADS_LIMIT }, signal),
    { refreshMs: 2 * 60_000 },
  );
  const { mutate } = res;
  useLiveEvent(['lead.created'], (ev) => {
    const lead = obj(ev.data.lead) as Lead | null;
    if (!lead || typeof lead.id !== 'string' || !lead.id || lead.campaignId !== campaignId) return;
    mutate((prev) => upsertLead(prev ?? [], { ...lead, data: obj(lead.data) ?? {} }));
  });
  return res;
}

export function usePages(campaignId: string | undefined): Resource<LandingPage[]> {
  const res = useResource<LandingPage[]>(
    campaignId ? `pages:${campaignId}` : null,
    (signal) => api.pages.list({ campaignId }, signal),
  );
  const reload = useDebounced(() => void res.reload(), 800);
  useLiveEvent(['page.saved', 'lead.created'], (ev) => {
    if (!ev.campaignId || ev.campaignId === campaignId) reload();
  });
  return res;
}

export function useLinks(campaignId: string | undefined): Resource<TrackedLink[]> {
  return useResource<TrackedLink[]>(
    campaignId ? `links:${campaignId}` : null,
    (signal) => api.links.list({ campaignId }, signal),
    { refreshMs: 5 * 60_000 },
  );
}
