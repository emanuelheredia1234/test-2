import type { CampaignStatus } from '../../../../../shared/types';
import type { Tone } from '../../../lib/tone';

export const CAMPAIGN_STATUS: Record<CampaignStatus, { label: string; tone: Tone; body: string }> = {
  draft: { label: 'Not started', tone: 'neutral', body: 'Saved, but the agent has not started on it.' },
  active: { label: 'Selling', tone: 'good', body: 'The agent works on this product.' },
  paused: { label: 'Paused', tone: 'warn', body: 'Kept as it is; the agent works on other products.' },
  archived: { label: 'Archived', tone: 'neutral', body: 'Put away. Its leads, pages and history are kept.' },
};

/** The status buttons offered for a product in each state. */
export function statusActions(status: CampaignStatus): { to: CampaignStatus; label: string; primary?: boolean }[] {
  switch (status) {
    case 'draft':
      return [{ to: 'active', label: 'Start selling', primary: true }, { to: 'archived', label: 'Archive' }];
    case 'active':
      return [{ to: 'paused', label: 'Pause' }, { to: 'archived', label: 'Archive' }];
    case 'paused':
      return [{ to: 'active', label: 'Resume selling', primary: true }, { to: 'archived', label: 'Archive' }];
    case 'archived':
      return [{ to: 'paused', label: 'Restore' }];
  }
}
