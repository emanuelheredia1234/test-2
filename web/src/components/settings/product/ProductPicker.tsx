import { Plus } from 'lucide-react';
import { useState } from 'react';
import type { Campaign, CampaignStatus } from '../../../../../shared/types';
import { api } from '../../../lib/api';
import { useAppState } from '../../../lib/appState';
import { useAsyncAction } from '../../../lib/hooks';
import { toast } from '../../../lib/toast';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { useConfirm } from '../../ui/ConfirmDialog';
import { Select } from '../../ui/Field';
import { AddProductSheet } from './AddProductSheet';
import { CAMPAIGN_STATUS, statusActions } from './campaignStatus';

/** Which product the screen edits, its status (start, pause, resume, archive, restore) and "add a product". */
export function ProductPicker({ campaign }: { campaign: Campaign | null }) {
  const { state, setCampaignId, upsertCampaign } = useAppState();
  const [adding, setAdding] = useState(false);
  const { confirm, dialog } = useConfirm();
  const setStatus = useAsyncAction((id: string, status: CampaignStatus) => api.campaigns.update(id, { status }), {
    errorPrefix: 'Could not change the product',
  });

  const change = async (to: CampaignStatus) => {
    if (!campaign) return;
    if (to === 'archived') {
      const ok = await confirm({
        title: `Archive ${campaign.name}?`,
        body: 'The agent stops working on it. Its leads, pages, links and history are kept, and you can restore it any time.',
        confirmLabel: 'Archive',
      });
      if (!ok) return;
    }
    const updated = await setStatus.run(campaign.id, to);
    if (!updated) return;
    upsertCampaign(updated);
    toast.success(
      to === 'active' ? `${updated.name}: selling` : to === 'paused' ? `${updated.name}: paused` : to === 'archived' ? `${updated.name}: archived` : `${updated.name}: updated`,
    );
  };

  const status = campaign ? CAMPAIGN_STATUS[campaign.status] : null;

  return (
    <Card className="flex flex-col gap-4 p-4 sm:p-5" aria-label="Product">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        {state.campaigns.length > 1 && campaign ? (
          <label className="flex min-w-0 flex-1 flex-col gap-1.5 text-sm font-medium text-ink">
            Product
            <Select value={campaign.id} onChange={(e) => setCampaignId(e.target.value)}>
              {state.campaigns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} · {CAMPAIGN_STATUS[c.status].label}
                </option>
              ))}
            </Select>
          </label>
        ) : (
          <div className="min-w-0 flex-1">
            <p className="text-sm text-ink-3">Product</p>
            <p className="truncate text-lg font-semibold">{campaign?.name ?? 'None yet'}</p>
          </div>
        )}
        <Button icon={Plus} onClick={() => setAdding(true)} className="sm:w-auto">
          Add a product
        </Button>
      </div>

      {campaign && status ? (
        <div className="flex flex-col gap-3 border-t border-line pt-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0" aria-live="polite">
            <Badge tone={status.tone}>{status.label}</Badge>
            <p className="mt-1 text-sm text-ink-3">{status.body}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {statusActions(campaign.status).map((a) => (
              <Button
                key={a.to}
                size="sm"
                variant={a.primary ? 'primary' : 'secondary'}
                loading={setStatus.busy}
                onClick={() => void change(a.to)}
              >
                {a.label}
              </Button>
            ))}
          </div>
        </div>
      ) : null}

      <AddProductSheet
        open={adding}
        onClose={() => setAdding(false)}
        onCreated={(c) => {
          upsertCampaign(c);
          setCampaignId(c.id);
          setAdding(false);
          toast.success(c.status === 'active' ? `Added ${c.name}. The agent starts reading about it.` : `Added ${c.name}`);
        }}
      />
      {dialog}
    </Card>
  );
}
