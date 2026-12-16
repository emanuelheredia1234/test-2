import { AppWindow, ArrowLeft, ArrowRight, Globe, Lock, Plus, RotateCw, X } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import type { LiveClientMessage } from '../../../../shared/api';
import type { BrowserStatus } from '../../../../shared/types';
import { cx } from '../../lib/cx';
import { hostOf } from '../../lib/format';
import { toast } from '../../lib/toast';
import { normalizeWebUrl } from '../../lib/url';
import { Button, IconButton } from '../ui/Button';
import { Sheet } from '../ui/Sheet';

/** Address bar text → URL to open: a web address, or a web search for anything else. */
export function addressToUrl(input: string): string | null {
  const text = input.trim();
  if (!text) return null;
  const url = /\s/.test(text) ? null : normalizeWebUrl(text);
  return url ?? `https://duckduckgo.com/?q=${encodeURIComponent(text)}`;
}

/**
 * Back / forward / reload, the address bar and the tab list. Usable only while the owner is driving and the live
 * connection is up (these travel over it).
 */
export function LiveToolbar({
  browser,
  driving: drivingRaw,
  connected = true,
  send,
}: {
  browser: BrowserStatus | null;
  driving: boolean;
  connected?: boolean;
  send: (msg: LiveClientMessage) => boolean;
}) {
  const driving = drivingRaw && connected;
  const [address, setAddress] = useState(browser?.url ?? '');
  const [editing, setEditing] = useState(false);
  const [tabsOpen, setTabsOpen] = useState(false);
  const url = browser?.url ?? '';
  const tabs = browser?.tabs ?? [];

  useEffect(() => {
    if (!editing) setAddress(url);
  }, [url, editing]);

  const post = (msg: LiveClientMessage) => {
    if (!send(msg)) toast.error('Not connected to the browser yet. Try again in a moment.');
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const target = addressToUrl(address);
    if (!target) return;
    post({ type: 'nav', action: 'goto', url: target });
    setEditing(false);
    (document.activeElement as HTMLElement | null)?.blur();
  };

  return (
    <div className="flex items-center gap-1">
      <IconButton icon={ArrowLeft} label="Back" disabled={!driving} onClick={() => post({ type: 'nav', action: 'back' })} />
      <IconButton icon={ArrowRight} label="Forward" disabled={!driving} onClick={() => post({ type: 'nav', action: 'forward' })} />
      <IconButton icon={RotateCw} label="Reload" disabled={!driving} onClick={() => post({ type: 'nav', action: 'reload' })} />
      <form onSubmit={submit} className="relative min-w-0 flex-1" role="search" aria-label="Address">
        <span className="pointer-events-none absolute inset-y-0 left-3 grid place-items-center text-ink-3">
          {url.startsWith('https://') ? <Lock className="size-3.5" aria-hidden /> : <Globe className="size-3.5" aria-hidden />}
        </span>
        <input
          type="text"
          inputMode="url"
          enterKeyHint="go"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          aria-label="Address"
          readOnly={!driving}
          value={editing ? address : driving ? url : hostOf(url) || url}
          placeholder={driving ? 'Search or type a web address' : 'No page open'}
          onFocus={(e) => {
            if (!driving) return;
            setEditing(true);
            setAddress(url);
            const input = e.target;
            // select() also focuses in Chromium: never pull focus back if the owner already moved on.
            requestAnimationFrame(() => {
              if (document.activeElement === input) input.select();
            });
          }}
          onBlur={() => setEditing(false)}
          onChange={(e) => setAddress(e.target.value)}
          className={cx(
            'h-11 w-full min-w-0 rounded-full border bg-surface pl-8 pr-3 text-[0.9375rem] text-ink outline-none transition-colors',
            driving ? 'border-field focus:border-accent' : 'cursor-default border-line text-ink-2',
          )}
        />
      </form>
      <Button
        size="sm"
        variant="ghost"
        icon={AppWindow}
        aria-label={`Tabs, ${tabs.length} open`}
        onClick={() => setTabsOpen(true)}
        className="min-h-11 px-2.5"
      >
        <span aria-hidden>{tabs.length || 1}</span>
      </Button>
      <Sheet open={tabsOpen} onClose={() => setTabsOpen(false)} title="Tabs">
        <ul className="flex flex-col gap-1.5">
          {tabs.map((t) => (
            <li key={t.id} className="flex items-center gap-1">
              <button
                type="button"
                disabled={!driving || t.active}
                onClick={() => {
                  post({ type: 'tab', action: 'switch', id: t.id });
                  setTabsOpen(false);
                }}
                aria-current={t.active ? 'true' : undefined}
                className={cx(
                  'flex min-h-12 min-w-0 flex-1 flex-col justify-center rounded-control px-3 text-left',
                  t.active ? 'bg-accent-soft' : 'hover:bg-surface-2 disabled:hover:bg-transparent',
                )}
              >
                <span className="truncate text-sm font-medium text-ink">{t.title || 'Untitled'}</span>
                <span className="truncate text-xs text-ink-3">
                  {t.active ? 'Showing now · ' : ''}
                  {hostOf(t.url) || t.url}
                </span>
              </button>
              {driving && tabs.length > 1 ? (
                <IconButton icon={X} label={`Close ${t.title || 'tab'}`} onClick={() => post({ type: 'tab', action: 'close', id: t.id })} />
              ) : null}
            </li>
          ))}
        </ul>
        {driving ? (
          <Button
            icon={Plus}
            className="mt-3"
            block
            onClick={() => {
              post({ type: 'tab', action: 'new' });
              setTabsOpen(false);
            }}
          >
            New tab
          </Button>
        ) : (
          <p className="mt-3 text-sm text-ink-3">
            {drivingRaw ? 'Reconnecting to the browser. Tabs can be changed again once it is back.' : 'Take control to switch, open or close tabs.'}
          </p>
        )}
      </Sheet>
    </div>
  );
}
