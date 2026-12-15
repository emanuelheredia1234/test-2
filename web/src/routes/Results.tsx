import { ChartNoAxesColumn } from 'lucide-react';
import { EmptyState } from '../components/ui/EmptyState';
import { PageHeader } from '../components/ui/PageHeader';

/** Route placeholder: the "pages" half of the dashboard replaces this screen. */
export function ResultsPage() {
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Results" />
      <div className="rounded-card border border-line bg-surface">
        <EmptyState icon={ChartNoAxesColumn} title="This screen is being built">
          Visits, clicks, leads and sales over time, your lead inbox, landing pages and tracked links.
        </EmptyState>
      </div>
    </div>
  );
}
