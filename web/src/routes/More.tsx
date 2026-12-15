import { ChevronRight, LogOut } from 'lucide-react';
import { Link } from 'react-router-dom';
import { CampaignSelect } from '../components/layout/CampaignSelect';
import { MORE_ITEMS } from '../components/layout/nav';
import { ThemeToggle } from '../components/layout/ThemeToggle';
import { Button } from '../components/ui/Button';
import { Card } from '../components/ui/Card';
import { useAppState } from '../lib/appState';
import { useSession } from '../lib/session';

const DESCRIPTIONS: Record<string, string> = {
  '/work': 'Tasks, plans and what each run did',
  '/brain': 'Playbook, lessons and teaching it new things',
  '/settings': 'Product, AI keys, budget, accounts, password',
};

/** Phone overflow menu: the sections that do not fit in the tab bar, plus app preferences. */
export function MorePage() {
  const { state } = useAppState();
  const { signOut } = useSession();
  return (
    <div className="flex flex-col gap-5">
      <h1 className="sr-only">More</h1>
      <Card className="overflow-hidden">
        <ul className="divide-y divide-line">
          {MORE_ITEMS.map((item) => {
            const Icon = item.icon;
            return (
              <li key={item.to}>
                <Link to={item.to} className="flex min-h-16 items-center gap-3.5 px-4 py-3 hover:bg-surface-2">
                  <span className="grid size-10 shrink-0 place-items-center rounded-full bg-accent-soft text-accent">
                    <Icon className="size-5" aria-hidden />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-semibold">{item.label}</span>
                    <span className="block truncate text-sm text-ink-3">{DESCRIPTIONS[item.to]}</span>
                  </span>
                  <ChevronRight className="size-5 shrink-0 text-ink-3" aria-hidden />
                </Link>
              </li>
            );
          })}
        </ul>
      </Card>

      <Card className="flex flex-col gap-4 p-4">
        <CampaignSelect label="Product in focus" />
        <div className="flex flex-col gap-1.5">
          <p className="text-sm font-medium">Appearance</p>
          <ThemeToggle className="w-full" />
        </div>
      </Card>

      <Button variant="secondary" icon={LogOut} onClick={() => void signOut()} block>
        Sign out
      </Button>
      <p className="text-center text-xs text-ink-3">
        {state.appName} {state.version}
      </p>
    </div>
  );
}
