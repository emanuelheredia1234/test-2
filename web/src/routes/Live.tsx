import { Hand, Keyboard, Maximize2, MonitorPlay, WifiOff, ZoomOut } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { BrowserControl } from '../../../shared/types';
import { DONE_RESPONSE } from '../components/home/HelpCard';
import { useOpenHelp } from '../components/home/NeedsYou';
import { DrivingBanner, HelpBanner, StepNote } from '../components/live/LiveBanners';
import { LiveStage } from '../components/live/LiveStage';
import { LiveToolbar } from '../components/live/LiveToolbar';
import { SoftKeyboardInput, SpecialKeysRow, type SoftKeyboardHandle } from '../components/live/SoftKeyboard';
import { useLiveStream } from '../components/live/useLiveStream';
import { Button, IconButton } from '../components/ui/Button';
import { api } from '../lib/api';
import { helpKindView } from '../lib/agentView';
import { hostOf } from '../lib/format';
import { useAsyncAction, useIsTouch } from '../lib/hooks';
import { live, useLive } from '../lib/live';
import { NO_ZOOM, type Zoom } from '../lib/zoom';

/**
 * The cloud browser, live: watch the agent, take control (tap = click, drag = scroll, soft keyboard + special
 * keys on phones; mouse, wheel and keys on desktop), hand back, and finish what a help request asked for.
 */
export function LivePage() {
  const stream = useLiveStream();
  const browser = useLive((s) => s.browser);
  const driving = browser?.control === 'human';
  // Input travels over the live socket: without it, taking control, typing and navigating cannot work.
  const connected = stream.state === 'open';
  const offlineReason =
    stream.state === 'connecting'
      ? 'Connecting to the browser. The controls switch on once the picture is live.'
      : 'Reconnecting to the browser. Taking control, typing and navigation come back with the connection.';
  const isTouch = useIsTouch();
  const [zoom, setZoom] = useState<Zoom>(NO_ZOOM);
  const [kbOpen, setKbOpen] = useState(false);
  const [composing, setComposing] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const keyboard = useRef<SoftKeyboardHandle>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const [params] = useSearchParams();
  const helpId = params.get('help');
  const { data: openHelp, resolve } = useOpenHelp();

  const help = useMemo(() => {
    const list = openHelp ?? [];
    return list.find((h) => h.id === helpId) ?? list.find((h) => helpKindView(h.kind).needsBrowser) ?? null;
  }, [openHelp, helpId]);

  const control = useAsyncAction(
    async (next: BrowserControl) => {
      const status = await api.browser.control(next);
      live.setBrowser(status);
      return status;
    },
    { errorPrefix: 'Could not switch control' },
  );
  const [resolving, setResolving] = useState(false);

  const finishHelp = async () => {
    if (!help) return;
    setResolving(true);
    const ok = await resolve(help, DONE_RESPONSE);
    if (ok && driving) await control.run('agent');
    setResolving(false);
  };

  // Navigation is input, so the page can only be opened while the owner drives: take control first.
  const openHelpPage = async (url: string) => {
    if (!driving && !(await control.run('human'))) return;
    stream.send({ type: 'nav', action: 'goto', url });
  };

  useEffect(() => {
    if (driving && connected && !isTouch) surfaceRef.current?.focus({ preventScroll: true });
    if (!driving || !connected) keyboard.current?.close();
  }, [driving, connected, isTouch]);

  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === frameRef.current && frameRef.current !== null);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  // Fit the stage and the control row under it into the viewport: everything above the stage (banners, toolbar)
  // plus what sits below it is the "chrome" the stage height must leave room for.
  const [chromePx, setChromePx] = useState(288);
  useLayoutEffect(() => {
    const measure = () => {
      const el = frameRef.current;
      if (!el || document.fullscreenElement) return;
      const top = el.getBoundingClientRect().top + window.scrollY;
      const below = isTouch ? 56 + 72 : 56 + 40;
      setChromePx(Math.round(top + below));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [isTouch, driving, help?.id]);

  const canFullscreen = typeof document !== 'undefined' && document.fullscreenEnabled;
  const chrome = { '--live-chrome': `${chromePx}px` } as CSSProperties;

  return (
    <div className="-mx-4 flex flex-col gap-3 sm:mx-0" style={chrome}>
      <h1 className="sr-only">Live browser</h1>
      {driving || help ? (
        <div className="flex flex-col gap-2 px-4 sm:px-0">
          {driving ? <DrivingBanner busy={control.busy} onHandBack={() => void control.run('agent')} /> : null}
          {help ? (
            <HelpBanner
              help={help}
              busy={resolving}
              onOpenPage={help.url && hostOf(help.url) !== hostOf(browser?.url) ? () => void openHelpPage(help.url ?? '') : null}
              offline={!connected}
              onDone={() => void finishHelp()}
            />
          ) : null}
        </div>
      ) : null}

      <div className="px-2 sm:px-0">
        <LiveToolbar browser={browser} driving={driving} connected={connected} send={stream.send} />
      </div>

      <LiveStage
        stream={stream}
        browser={browser}
        driving={driving && connected}
        zoom={zoom}
        setZoom={setZoom}
        surfaceRef={surfaceRef}
        frameRef={frameRef}
        fullscreen={fullscreen}
        keepFocusElsewhere={kbOpen}
      >
        {isTouch && driving && connected ? (
          <SoftKeyboardInput ref={keyboard} send={stream.send} onOpenChange={setKbOpen} onComposing={setComposing} />
        ) : null}
      </LiveStage>

      <div className="flex flex-col gap-3 px-4 sm:px-0">
        <div className="flex flex-wrap items-center gap-2">
          {driving ? (
            <Button icon={MonitorPlay} loading={control.busy} onClick={() => void control.run('agent')} className="flex-1 sm:flex-none">
              Hand back to the agent
            </Button>
          ) : (
            <Button
              variant="primary"
              icon={Hand}
              loading={control.busy}
              disabled={!connected}
              aria-describedby={connected ? undefined : 'live-offline'}
              onClick={() => void control.run('human')}
              className="flex-1 sm:flex-none"
            >
              Take control
            </Button>
          )}
          {isTouch && driving ? (
            <IconButton
              icon={Keyboard}
              variant="secondary"
              label={kbOpen ? 'Hide keyboard' : 'Show keyboard'}
              pressed={kbOpen}
              disabled={!connected}
              aria-describedby={connected ? undefined : 'live-offline'}
              onClick={() => (kbOpen ? keyboard.current?.close() : keyboard.current?.open())}
            />
          ) : null}
          {zoom.scale > 1 ? <IconButton icon={ZoomOut} variant="secondary" label="Reset zoom" onClick={() => setZoom(NO_ZOOM)} /> : null}
          {canFullscreen ? (
            <IconButton
              icon={Maximize2}
              variant="secondary"
              label="Full screen"
              onClick={() => void frameRef.current?.requestFullscreen().catch(() => undefined)}
            />
          ) : null}
        </div>
        {!connected ? (
          <p id="live-offline" role="status" className="flex items-start gap-1.5 text-sm text-ink-2">
            <WifiOff className="mt-0.5 size-4 shrink-0 text-ink-3" aria-hidden />
            <span>{offlineReason}</span>
          </p>
        ) : null}
        {isTouch && driving && connected ? <SpecialKeysRow send={stream.send} docked={kbOpen} composing={composing} /> : null}
        <StepNote />
        {driving && !isTouch ? (
          <p className="text-xs text-ink-3">
            While the picture is focused, your keys go to the page. Press Esc twice to move focus back to the dashboard.
          </p>
        ) : null}
        {isTouch && !driving ? (
          <p className="text-xs text-ink-3">Pinch with two fingers to zoom in. Take control to tap, scroll and type.</p>
        ) : null}
      </div>
    </div>
  );
}
