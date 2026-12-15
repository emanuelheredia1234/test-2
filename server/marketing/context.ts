import type { Campaign } from '../../shared/types';
import type { CryptoBox } from '../crypto/box';
import type { Repos } from '../db/repos';
import type { EventBus } from '../events';
import type { Brain } from '../llm/types';
import type { SettingsStore } from '../settings';
import { notFound } from '../util/errors';
import type { Logger } from '../util/log';

/** What every part of the marketing service needs. */
export interface MarketingContext {
  repos: Repos;
  bus: EventBus;
  brain: Brain;
  box: CryptoBox;
  settings: SettingsStore;
  /** Public origin without a trailing slash. */
  base(): string;
  log: Logger;
}

export async function requireCampaign(ctx: MarketingContext, campaignId: string): Promise<Campaign> {
  const campaign = typeof campaignId === 'string' && campaignId ? await ctx.repos.campaigns.get(campaignId) : null;
  if (!campaign) throw notFound('Campaign not found');
  return campaign;
}

/** Where the owner reviews leads and sales in the dashboard. */
export function dashboardResultsUrl(ctx: MarketingContext): string {
  return `${ctx.base()}/results`;
}
