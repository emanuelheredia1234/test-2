import { Settings } from 'lucide-react';
import { EmptyState } from '../components/ui/EmptyState';
import { PageHeader } from '../components/ui/PageHeader';

/** Route placeholder: the "pages" half of the dashboard replaces this screen. */
export function SettingsPage() {
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Settings" />
      <div className="rounded-card border border-line bg-surface">
        <EmptyState icon={Settings} title="This screen is being built">
          Your product, AI keys, autonomy and budget, business identity, accounts, browser and password.
        </EmptyState>
      </div>
    </div>
  );
}
