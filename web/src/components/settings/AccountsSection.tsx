import { Bot, Copy, Eye, EyeOff, KeyRound, Pencil, Plus, RefreshCw, Trash2, User } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { AccountEntry } from '../../../../shared/types';
import { api } from '../../lib/api';
import { useAppState } from '../../lib/appState';
import { useAsyncAction, useResource } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { Badge, type Tone } from '../ui/Badge';
import { Banner } from '../ui/Banner';
import { Button, IconButton } from '../ui/Button';
import { Card } from '../ui/Card';
import { useConfirm } from '../ui/ConfirmDialog';
import { EmptyState } from '../ui/EmptyState';
import { RelativeTime } from '../ui/RelativeTime';
import { LoadingRegion, Skeleton } from '../ui/Skeleton';
import { AccountSheet } from './AccountSheet';
import { SectionHeading } from './FormCard';
import { ACCOUNT_STATUS_TEXT, sortAccounts } from './logic';

const STATUS_TONE: Record<AccountEntry['status'], Tone> = {
  active: 'good',
  needs_login: 'warn',
  needs_verification: 'warn',
  blocked: 'bad',
};

/** How long a revealed password stays on screen. */
export const REVEAL_MS = 30_000;

/** Accounts vault: what the agent created or was given, with an explicit, short-lived password reveal. */
export function AccountsSection() {
  const { state } = useAppState();
  const accounts = useResource('accounts', (signal) => api.accounts.list(signal));
  const [editing, setEditing] = useState<AccountEntry | null | 'new'>(null);
  const { confirm, dialog } = useConfirm();
  const remove = useAsyncAction((id: string) => api.accounts.remove(id), { errorPrefix: 'Could not remove the account' });

  const list = sortAccounts(accounts.data ?? []);
  const attention = list.filter((a) => a.status !== 'active').length;

  const onRemove = async (a: AccountEntry) => {
    const ok = await confirm({
      title: `Remove ${a.label || a.site}?`,
      body: `The vault forgets the user name and password for ${a.site}. The account itself stays on ${a.site}; the agent just can no longer sign in to it on its own.`,
      confirmLabel: 'Remove account',
    });
    if (!ok) return;
    const before = accounts.data;
    accounts.mutate((l) => (l ?? []).filter((x) => x.id !== a.id));
    if (!(await remove.run(a.id))) {
      if (before) accounts.mutate(before);
    } else {
      toast.success(`Removed ${a.label || a.site}`);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <Card className="flex flex-col gap-4 p-4 sm:p-5" aria-labelledby="vault-title">
        <SectionHeading
          id="vault-title"
          title="Accounts vault"
          description="Sites where the agent has a login. Passwords are stored encrypted and are only shown when you ask."
          action={
            <Button variant="primary" size="sm" icon={Plus} onClick={() => setEditing('new')}>
              Add account
            </Button>
          }
        />
        {attention > 0 ? (
          <Banner tone="warn" title={`${attention} ${attention === 1 ? 'account needs' : 'accounts need'} you`}>
            Sign in once in Live and the browser remembers it. Then set the status back to “Signed in”.
          </Banner>
        ) : null}
      </Card>

      {accounts.loading ? (
        <LoadingRegion label="Loading accounts">
          <div className="flex flex-col gap-3">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-28 w-full rounded-card" />
            ))}
          </div>
        </LoadingRegion>
      ) : accounts.error && !accounts.data ? (
        <Card>
          <EmptyState
            icon={KeyRound}
            title="Could not load the accounts"
            action={
              <Button icon={RefreshCw} onClick={() => void accounts.reload()}>
                Try again
              </Button>
            }
          >
            Check your connection, then try again.
          </EmptyState>
        </Card>
      ) : list.length === 0 ? (
        <Card>
          <EmptyState
            icon={KeyRound}
            title="No accounts yet"
            action={
              <Button icon={Plus} onClick={() => setEditing('new')}>
                Add an account
              </Button>
            }
          >
            The agent adds the accounts it creates here. Add your own (for example your business Instagram) so it can sign in
            without asking.
          </EmptyState>
        </Card>
      ) : (
        <ul className="flex flex-col gap-3" aria-label="Accounts">
          {list.map((a) => (
            <li key={a.id}>
              <AccountCard
                account={a}
                campaignName={state.campaigns.find((c) => c.id === a.campaignId)?.name ?? null}
                onEdit={() => setEditing(a)}
                onRemove={() => void onRemove(a)}
              />
            </li>
          ))}
        </ul>
      )}

      <AccountSheet
        open={editing !== null}
        account={editing === 'new' ? null : editing}
        campaigns={state.campaigns.filter((c) => c.status !== 'archived')}
        onClose={() => setEditing(null)}
        onSaved={(saved) => {
          accounts.mutate((l) => {
            const cur = l ?? [];
            return cur.some((x) => x.id === saved.id) ? cur.map((x) => (x.id === saved.id ? saved : x)) : [...cur, saved];
          });
          toast.success(editing === 'new' ? `Added ${saved.label || saved.site}` : `Saved ${saved.label || saved.site}`);
          setEditing(null);
        }}
      />
      {dialog}
    </div>
  );
}

function AccountCard({
  account: a,
  campaignName,
  onEdit,
  onRemove,
}: {
  account: AccountEntry;
  campaignName: string | null;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const showLabel = a.label && a.label.toLowerCase() !== a.site.toLowerCase();
  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-full bg-surface-2 text-sm font-semibold uppercase text-ink-2" aria-hidden>
          {a.site.replace(/^www\./, '').slice(0, 2)}
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="truncate font-semibold text-ink">{showLabel ? a.label : a.site}</h3>
          <p className="truncate text-sm text-ink-3">
            {showLabel ? `${a.site} · ` : ''}
            {a.username || 'No user name'}
          </p>
        </div>
        <Badge tone={STATUS_TONE[a.status]} className="shrink-0">
          {ACCOUNT_STATUS_TEXT[a.status]}
        </Badge>
      </div>

      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-3">
        <span className="inline-flex items-center gap-1">
          {a.createdBy === 'agent' ? <Bot className="size-3.5" aria-hidden /> : <User className="size-3.5" aria-hidden />}
          {a.createdBy === 'agent' ? 'Created by the agent' : 'Added by you'}
        </span>
        <span>{campaignName ? `For ${campaignName}` : 'Every product'}</span>
        <span>
          Updated <RelativeTime iso={a.updatedAt} />
        </span>
      </p>

      {a.notes ? <p className="whitespace-pre-wrap break-words text-sm text-ink-2">{a.notes}</p> : null}

      <RevealPanel account={a} />

      <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
        {a.loginUrl ? (
          <a
            href={a.loginUrl}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="inline-flex min-h-9 items-center rounded-control px-2 text-sm font-medium text-accent hover:underline pointer-coarse:min-h-11"
          >
            Login page
          </a>
        ) : null}
        <span className="flex-1" />
        <Button size="sm" variant="ghost" icon={Pencil} onClick={onEdit}>
          Edit
        </Button>
        <IconButton icon={Trash2} label={`Remove ${a.label || a.site}`} size="sm" onClick={onRemove} className="text-bad hover:text-bad" />
      </div>
    </Card>
  );
}

/** Shows the stored credentials for REVEAL_MS after an explicit request, then forgets them (never stored). */
function RevealPanel({ account }: { account: AccountEntry }) {
  const [secret, setSecret] = useState<{ username: string; password: string } | null>(null);
  const [left, setLeft] = useState(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const reveal = useAsyncAction(() => api.accounts.reveal(account.id), { errorPrefix: 'Could not show the password' });

  const hide = () => {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
    setSecret(null);
    setLeft(0);
  };

  useEffect(() => hide, []);

  if (!account.hasPassword) return <p className="text-sm text-ink-3">No password stored.</p>;

  if (!secret) {
    return (
      <div>
        <Button
          size="sm"
          icon={Eye}
          loading={reveal.busy}
          onClick={async () => {
            const result = await reveal.run();
            if (!result) return;
            setSecret(result);
            const until = Date.now() + REVEAL_MS;
            setLeft(Math.ceil(REVEAL_MS / 1000));
            if (timer.current) clearInterval(timer.current);
            timer.current = setInterval(() => {
              const s = Math.ceil((until - Date.now()) / 1000);
              if (s <= 0) hide();
              else setLeft(s);
            }, 250);
          }}
        >
          Show password
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 rounded-control border border-warn/40 bg-warn-soft p-3" role="group" aria-label={`Password for ${account.site}`}>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 select-all break-all font-mono text-[0.9375rem] text-ink">{secret.password || '(empty)'}</code>
        <IconButton
          icon={Copy}
          label="Copy password"
          size="sm"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(secret.password);
              toast.success('Password copied');
            } catch {
              toast.error('Your browser blocked copying. Select the password and copy it by hand.');
            }
          }}
        />
        <IconButton icon={EyeOff} label="Hide password" size="sm" onClick={hide} />
      </div>
      <p className="text-xs text-ink-2" aria-live="off">
        Hides in {left} s. Never paste it into a chat or e-mail.
      </p>
    </div>
  );
}
