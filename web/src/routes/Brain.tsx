import { MemoryLibrary } from '../components/brain/MemoryLibrary';
import { RhythmCard } from '../components/brain/RhythmCard';
import { TeachCard } from '../components/brain/TeachCard';
import { CampaignSelect } from '../components/layout/CampaignSelect';
import { PageHeader } from '../components/ui/PageHeader';
import { useAppState } from '../lib/appState';

/** Brain: what the agent knows (long-term memory by kind) and how it learns (teach it, reviews, sprints). */
export function BrainPage() {
  const { campaign } = useAppState();
  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Brain"
        subtitle="What the agent knows, and how it gets better at selling."
        actions={<CampaignSelect className="w-full sm:w-64 lg:hidden" />}
      />
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem] lg:grid-rows-[auto_1fr] lg:items-start">
        <div className="min-w-0 lg:col-start-2 lg:row-start-1">
          <TeachCard key={campaign?.id ?? 'none'} campaign={campaign} />
        </div>
        <div className="min-w-0 lg:col-start-1 lg:row-span-2 lg:row-start-1">
          <MemoryLibrary campaign={campaign} />
        </div>
        <div className="min-w-0 lg:col-start-2 lg:row-start-2">
          <RhythmCard campaign={campaign} />
        </div>
      </div>
    </div>
  );
}
