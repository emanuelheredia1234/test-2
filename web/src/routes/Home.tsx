import { ActivityFeed } from '../components/activity/ActivityFeed';
import { HealthNotes } from '../components/home/HealthNotes';
import { KpiRow } from '../components/home/KpiRow';
import { LiveThumbnail } from '../components/home/LiveThumbnail';
import { NeedsYou } from '../components/home/NeedsYou';
import { StatusHero } from '../components/home/StatusHero';
import { Card, SectionTitle } from '../components/ui/Card';
import { useMediaQuery } from '../lib/hooks';

/** Home: the agent's current activity first, then what needs the owner, results, the browser and the feed. */
export function HomePage() {
  // One thumbnail only (each holds a socket): beside the hero on wide screens, lower down on phones.
  const wide = useMediaQuery('(min-width: 1024px)');
  return (
    <div className="flex flex-col gap-6">
      <h1 className="sr-only">Home</h1>
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start xl:grid-cols-[minmax(0,1fr)_24rem]">
        <StatusHero />
        {wide ? <LiveThumbnail /> : null}
      </div>
      <NeedsYou />
      <KpiRow />
      <HealthNotes />
      {wide ? null : <LiveThumbnail />}
      <section aria-labelledby="activity-title" className="flex flex-col gap-2">
        <SectionTitle id="activity-title" title="Activity" />
        <Card className="px-4 pb-2 sm:px-5">
          <ActivityFeed />
        </Card>
      </section>
    </div>
  );
}
