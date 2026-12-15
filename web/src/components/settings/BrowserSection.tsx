import { CircleAlert, CircleCheck, CirclePause, LogOut, MonitorPlay, RotateCw } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { AppSettings } from '../../../../shared/types';
import { api } from '../../lib/api';
import { useAsyncAction } from '../../lib/hooks';
import { live, useLive } from '../../lib/live';
import { toast } from '../../lib/toast';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { useConfirm } from '../ui/ConfirmDialog';
import { Field, TextInput } from '../ui/Field';
import { RelativeTime } from '../ui/RelativeTime';
import { Skeleton } from '../ui/Skeleton';
import { FormCard, SectionHeading } from './FormCard';
import { isRemoteBrowserUrl, parseWholeNumber } from './logic';
import { useSettingsForm } from './useSettingsForm';

/** Browser: live status, restart, the remote CDP address, the window size and "sign out of all sites". */
export function BrowserSection({ settings }: { settings: AppSettings }) {
  return (
    <div className="flex flex-col gap-4">
      <StatusCard />
      <ConnectionCard settings={settings} />
      <SignOutCard />
    </div>
  );
}

function StatusCard() {
  const browser = useLive((s) => s.browser);
  const restart = useAsyncAction(async () => {
    live.setBrowser(await api.browser.restart());
    return true;
  }, {
    errorPrefix: 'Could not restart the browser',
  });

  if (!browser) {
    return (
      <Card className="flex flex-col gap-3 p-5" aria-label="Browser status">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-4 w-3/4" />
      </Card>
    );
  }
  const tabs = browser.tabs.length;
  return (
    <Card className="flex flex-col gap-4 p-4 sm:p-5" aria-labelledby="browser-status-title">
      <SectionHeading
        id="browser-status-title"
        title="Status"
        description={browser.mode === 'remote' ? 'Connected to your remote browser.' : 'Chromium running on the Rainmaker server.'}
      />
      <div aria-live="polite" className="flex flex-wrap gap-2">
        {browser.lastError ? (
          <Badge tone="bad" icon={CircleAlert}>
            Problem
          </Badge>
        ) : browser.running ? (
          <Badge tone="good" icon={CircleCheck}>
            Running
          </Badge>
        ) : (
          <Badge icon={CirclePause}>Not started</Badge>
        )}
        {browser.control === 'human' ? <Badge tone="warn">You are driving</Badge> : null}
      </div>
      {browser.lastError ? <p className="break-words text-sm text-bad">{browser.lastError}</p> : null}
      <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-0.5 sm:col-span-2">
          <dt className="text-ink-3">Open page</dt>
          <dd className="min-w-0 text-ink">
            {browser.url ? (
              <>
                <span className="block truncate">{browser.title || browser.url}</span>
                <span className="block truncate text-ink-3">{browser.url}</span>
              </>
            ) : (
              'Nothing open'
            )}
          </dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-ink-3">Tabs and viewers</dt>
          <dd className="text-ink">
            {tabs} {tabs === 1 ? 'tab' : 'tabs'} · {browser.viewers} watching
          </dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-ink-3">Sign-ins last backed up</dt>
          <dd className="text-ink">{browser.stateSavedAt ? <RelativeTime iso={browser.stateSavedAt} /> : 'Not yet'}</dd>
        </div>
      </dl>
      <div className="flex flex-wrap gap-2">
        <Link
          to="/live"
          className="inline-flex min-h-11 items-center gap-2 rounded-control bg-accent px-4 font-medium text-accent-ink hover:bg-accent-strong"
        >
          <MonitorPlay className="size-4" aria-hidden />
          Watch live
        </Link>
        <Button
          icon={RotateCw}
          loading={restart.busy}
          onClick={async () => {
            if (await restart.run()) toast.success('Browser restarted');
          }}
        >
          Restart browser
        </Button>
      </div>
    </Card>
  );
}

function ConnectionCard({ settings }: { settings: AppSettings }) {
  const form = useSettingsForm<{ cdpUrl: string; width: string; height: string }>(settings, {
    pick: (s) => ({ cdpUrl: s.browser.cdpUrl ?? '', width: String(s.browser.width), height: String(s.browser.height) }),
    validate: (d) => ({
      cdpUrl: !d.cdpUrl.trim() || isRemoteBrowserUrl(d.cdpUrl) ? undefined : 'Start the address with ws://, wss://, http:// or https://.',
      width: parseWholeNumber(d.width, 800, 1920) === null ? 'Use a width from 800 to 1,920 pixels.' : undefined,
      height: parseWholeNumber(d.height, 600, 1200) === null ? 'Use a height from 600 to 1,200 pixels.' : undefined,
    }),
    toPatch: (d) => ({
      browser: {
        cdpUrl: d.cdpUrl.trim() || null,
        width: parseWholeNumber(d.width, 800, 1920) ?? settings.browser.width,
        height: parseWholeNumber(d.height, 600, 1200) ?? settings.browser.height,
      },
    }),
    success: 'Browser settings saved. Restart the browser to apply them.',
  });
  return (
    <FormCard
      id="browser-connection"
      title="Where it runs"
      description="Leave the remote address empty to use Chromium on this server. A remote browser (any Chrome DevTools endpoint) helps when sites block cloud servers."
      dirty={form.dirty}
      saving={form.saving}
      error={form.error}
      onSubmit={() => void form.submit()}
      onDiscard={form.discard}
    >
      <Field label="Remote browser address (CDP URL)" optional error={form.errors.cdpUrl} hint="For example wss://browser.example.com/devtools?token=…">
        {(p) => (
          <TextInput
            {...p}
            type="url"
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="wss://…"
            maxLength={500}
            className="font-mono text-[0.9375rem]"
            value={form.draft.cdpUrl}
            onChange={(e) => form.set('cdpUrl', e.target.value)}
          />
        )}
      </Field>
      <fieldset className="flex flex-col gap-1.5">
        <legend className="mb-1.5 text-sm font-medium text-ink">Window size</legend>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Width" error={form.errors.width}>
            {(p) => <TextInput {...p} inputMode="numeric" value={form.draft.width} onChange={(e) => form.set('width', e.target.value)} />}
          </Field>
          <Field label="Height" error={form.errors.height}>
            {(p) => <TextInput {...p} inputMode="numeric" value={form.draft.height} onChange={(e) => form.set('height', e.target.value)} />}
          </Field>
        </div>
        <p className="text-sm text-ink-3">In pixels. Most sites look right at 1280 × 800.</p>
      </fieldset>
    </FormCard>
  );
}

function SignOutCard() {
  const { confirm, dialog } = useConfirm();
  const clear = useAsyncAction(async () => {
    live.setBrowser(await api.browser.clear());
    return true;
  }, {
    errorPrefix: 'Could not sign out of the sites',
  });
  return (
    <Card className="flex flex-col gap-4 border-bad/30 p-4 sm:p-5" aria-labelledby="browser-signout-title">
      <SectionHeading
        id="browser-signout-title"
        title="Sign out of all sites"
        description="Wipes every cookie and login the browser keeps. Use it if you think an account was misused or you want a clean start."
      />
      <div>
        <Button
          variant="danger"
          icon={LogOut}
          loading={clear.busy}
          onClick={async () => {
            const ok = await confirm({
              title: 'Sign out of every site?',
              body: (
                <div className="flex flex-col gap-2">
                  <p>The browser forgets every login, cookie and saved session, on this server and in its backup.</p>
                  <p>
                    Afterwards the agent will ask you to sign in again (in Live) before it can post or reply anywhere. Passwords in
                    the Accounts vault are kept.
                  </p>
                </div>
              ),
              confirmLabel: 'Sign out of all sites',
            });
            if (ok && (await clear.run())) toast.success('Signed out of every site');
          }}
        >
          Sign out of all sites
        </Button>
      </div>
      {dialog}
    </Card>
  );
}
