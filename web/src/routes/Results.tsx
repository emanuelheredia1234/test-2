import { ChartNoAxesColumn, FileText, Inbox, Link2, Package } from 'lucide-react';
import { Link, Navigate, Route, Routes } from 'react-router-dom';
import { LeadsPanel } from '../components/results/LeadsPanel';
import { LinksPanel } from '../components/results/LinksPanel';
import { Overview } from '../components/results/Overview';
import { PagesPanel } from '../components/results/PagesPanel';
import { useLeads } from '../components/results/useResultsData';
import { Card } from '../components/ui/Card';
import { EmptyState } from '../components/ui/EmptyState';
import { CampaignSelect } from '../components/layout/CampaignSelect';
import { PageHeader } from '../components/ui/PageHeader';
import { TabLinks } from '../components/ui/TabLinks';
import { useAppState } from '../lib/appState';

/** Results: is it selling? Overview (numbers and what works), the lead inbox, landing pages and tracked links. */
export function ResultsPage() {
  const { campaign } = useAppState();
  const leads = useLeads(campaign?.id);
  const fresh = leads.data?.filter((l) => l.status === 'new').length ?? 0;

  if (!campaign) {
    return (
      <div className="flex flex-col gap-6">
        <PageHeader title="Results" />
        <Card>
          <EmptyState
            icon={Package}
            title="Nothing to measure yet"
            action={
              <Link
                to="/settings"
                className="inline-flex min-h-11 items-center rounded-control bg-accent px-4 font-medium text-accent-ink hover:bg-accent-strong"
              >
                Add a product
              </Link>
            }
          >
            Add the product or service you want to sell. Visits, leads and sales show up here as soon as the agent starts working on it.
          </EmptyState>
        </Card>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader title="Results" subtitle="Is it selling? Numbers, leads, pages and links." actions={<CampaignSelect className="w-full sm:w-64 lg:hidden" />} />
      <TabLinks
        label="Results sections"
        className="lg:max-w-xl"
        tabs={[
          { to: '/results', label: 'Overview', icon: ChartNoAxesColumn, end: true },
          { to: '/results/leads', label: 'Leads', icon: Inbox, count: fresh },
          { to: '/results/pages', label: 'Pages', icon: FileText },
          { to: '/results/links', label: 'Links', icon: Link2 },
        ]}
      />
      <Routes>
        <Route index element={<Overview key={campaign.id} campaign={campaign} />} />
        <Route path="leads" element={<LeadsPanel key={campaign.id} campaign={campaign} />} />
        <Route path="pages" element={<PagesPanel key={campaign.id} campaign={campaign} />} />
        <Route path="links" element={<LinksPanel key={campaign.id} campaign={campaign} />} />
        <Route path="*" element={<Navigate to="/results" replace />} />
      </Routes>
    </div>
  );
}
