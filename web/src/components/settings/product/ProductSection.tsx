import { Package, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { Campaign } from '../../../../../shared/types';
import { api } from '../../../lib/api';
import { useAppState } from '../../../lib/appState';
import { useAsyncAction } from '../../../lib/hooks';
import { toast } from '../../../lib/toast';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { useConfirm } from '../../ui/ConfirmDialog';
import { EmptyState } from '../../ui/EmptyState';
import { SectionHeading } from '../FormCard';
import { AddProductSheet } from './AddProductSheet';
import { BasicsCard } from './BasicsCard';
import { BriefCard } from './BriefCard';
import { ProductPicker } from './ProductPicker';
import { SourcesCard } from './SourcesCard';
import { StrategyCard } from './StrategyCard';

/** Product settings for the product in focus (switchable here), plus adding, pausing, archiving and deleting. */
export function ProductSection() {
  const { campaign } = useAppState();
  if (!campaign) return <NoProduct />;
  return (
    <div className="flex flex-col gap-4">
      <ProductPicker campaign={campaign} />
      {/* Keyed by product so drafts never leak from one product to another. */}
      <div key={campaign.id} className="flex flex-col gap-4">
        <BasicsCard campaign={campaign} />
        <SourcesCard campaign={campaign} />
        <BriefCard campaign={campaign} />
        <StrategyCard campaign={campaign} />
        <DeleteCard campaign={campaign} />
      </div>
    </div>
  );
}

function NoProduct() {
  const { upsertCampaign, setCampaignId } = useAppState();
  const [adding, setAdding] = useState(false);
  return (
    <Card>
      <EmptyState
        icon={Package}
        title="Nothing to sell yet"
        action={
          <Button variant="primary" icon={Plus} onClick={() => setAdding(true)}>
            Add a product
          </Button>
        }
      >
        Tell the agent what you sell: a website and/or a few files, and what counts as a sale.
      </EmptyState>
      <AddProductSheet
        open={adding}
        onClose={() => setAdding(false)}
        onCreated={(c) => {
          upsertCampaign(c);
          setCampaignId(c.id);
          setAdding(false);
          toast.success(`Added ${c.name}`);
        }}
      />
    </Card>
  );
}

function DeleteCard({ campaign }: { campaign: Campaign }) {
  const { refresh } = useAppState();
  const { confirm, dialog } = useConfirm();
  const remove = useAsyncAction(() => api.campaigns.remove(campaign.id), { errorPrefix: 'Could not delete the product' });
  return (
    <Card className="flex flex-col gap-4 border-bad/30 p-4 sm:p-5" aria-labelledby="delete-product-title">
      <SectionHeading
        id="delete-product-title"
        title="Delete this product"
        description="Deletes the product with its tasks, leads, landing pages, links and history. To keep them, archive it instead."
      />
      <div>
        <Button
          variant="danger"
          icon={Trash2}
          loading={remove.busy}
          onClick={async () => {
            const ok = await confirm({
              title: `Delete ${campaign.name} for good?`,
              body: (
                <div className="flex flex-col gap-2">
                  <p>Its tasks, leads, landing pages, tracked links, files and history are deleted. Published pages stop working.</p>
                  <p>This cannot be undone. Archiving keeps everything.</p>
                </div>
              ),
              confirmLabel: 'Delete for good',
            });
            if (!ok) return;
            if (await remove.run()) {
              toast.success(`Deleted ${campaign.name}`);
              await refresh();
            }
          }}
        >
          Delete product
        </Button>
      </div>
      {dialog}
    </Card>
  );
}
