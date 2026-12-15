import { ListTodo } from 'lucide-react';
import { EmptyState } from '../components/ui/EmptyState';
import { PageHeader } from '../components/ui/PageHeader';

/** Route placeholder: the "pages" half of the dashboard replaces this screen. */
export function WorkPage() {
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Work" />
      <div className="rounded-card border border-line bg-surface">
        <EmptyState icon={ListTodo} title="This screen is being built">
          The task backlog (now, next, waiting on you, done) and a step-by-step log of every run.
        </EmptyState>
      </div>
    </div>
  );
}
