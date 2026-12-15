import { History, ListTodo, Package } from 'lucide-react';
import { Link, Navigate, Route, Routes, useParams } from 'react-router-dom';
import { Card } from '../components/ui/Card';
import { EmptyState } from '../components/ui/EmptyState';
import { CampaignSelect } from '../components/layout/CampaignSelect';
import { PageHeader } from '../components/ui/PageHeader';
import { TabLinks } from '../components/ui/TabLinks';
import { RunDetail } from '../components/work/RunDetail';
import { RunList } from '../components/work/RunList';
import { TaskBoard } from '../components/work/TaskBoard';
import { useAppState } from '../lib/appState';

function RunRoute() {
  const { id } = useParams();
  return id ? <RunDetail key={id} runId={id} /> : <Navigate to="/work/runs" replace />;
}

/** Work: what the agent is doing (the backlog) and what it did (runs with their step logs). */
export function WorkPage() {
  const { campaign } = useAppState();

  const tabs = (
    <TabLinks
      label="Work sections"
      className="lg:max-w-sm"
      tabs={[
        { to: '/work', label: 'Tasks', icon: ListTodo, end: true },
        { to: '/work/runs', label: 'Runs', icon: History, end: true },
      ]}
    />
  );

  if (!campaign) {
    return (
      <div className="flex flex-col gap-6">
        <PageHeader title="Work" />
        <Card>
          <EmptyState
            icon={Package}
            title="No work yet"
            action={
              <Link
                to="/settings"
                className="inline-flex min-h-11 items-center rounded-control bg-accent px-4 font-medium text-accent-ink hover:bg-accent-strong"
              >
                Add a product
              </Link>
            }
          >
            Once you add a product, the agent writes a plan here and works through it task by task.
          </EmptyState>
        </Card>
      </div>
    );
  }

  const header = (
    <PageHeader title="Work" subtitle="What it is doing, what is next, and what it did." actions={<CampaignSelect className="w-full sm:w-64 lg:hidden" />} />
  );

  return (
    <Routes>
      <Route
        index
        element={
          <div className="flex flex-col gap-5">
            {header}
            {tabs}
            <TaskBoard key={campaign.id} campaign={campaign} />
          </div>
        }
      />
      <Route
        path="runs"
        element={
          <div className="flex flex-col gap-5">
            {header}
            {tabs}
            <RunList key={campaign.id} campaign={campaign} />
          </div>
        }
      />
      <Route path="runs/:id" element={<RunRoute />} />
      <Route path="*" element={<Navigate to="/work" replace />} />
    </Routes>
  );
}
