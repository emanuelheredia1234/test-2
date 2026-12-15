import { Brain } from 'lucide-react';
import { EmptyState } from '../components/ui/EmptyState';
import { PageHeader } from '../components/ui/PageHeader';

/** Route placeholder: the "pages" half of the dashboard replaces this screen. */
export function BrainPage() {
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Brain" />
      <div className="rounded-card border border-line bg-surface">
        <EmptyState icon={Brain} title="This screen is being built">
          The agent's playbook, lessons, skills, facts and research, and a way to teach it something new.
        </EmptyState>
      </div>
    </div>
  );
}
