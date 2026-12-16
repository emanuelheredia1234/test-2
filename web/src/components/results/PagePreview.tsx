import { ExternalLink, Monitor, Smartphone } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { PagePreview as PagePreviewAddress } from '../../../../shared/api';
import type { LandingPage } from '../../../../shared/types';
import { api, errorMessage } from '../../lib/api';
import { useElementWidth } from '../../lib/hooks';
import { Segmented } from '../ui/Segmented';
import { Sheet } from '../ui/Sheet';
import { Skeleton } from '../ui/Skeleton';

const WIDTHS = { phone: 390, desktop: 1280 } as const;

/**
 * A device-sized, scaled-down view of a page in a sandboxed frame. `src` loads the page from the server through a
 * signed preview address (POST /api/pages/:id/preview): scripts and the lead form work as for visitors, but no visit is
 * counted and a submitted form creates no lead. `html` previews unsaved HTML inline with every sandbox permission
 * withheld (no scripts, forms or popups).
 */
export function PageFrame({ src, html, title, height = 560 }: { src?: string; html?: string; title: string; height?: number }) {
  const [device, setDevice] = useState<'phone' | 'desktop'>('phone');
  const [ref, width] = useElementWidth<HTMLDivElement>();
  const frameW = WIDTHS[device];
  const scale = width > 0 ? Math.min(1, width / frameW) : 1;
  const shownW = frameW * scale;
  return (
    <div className="flex flex-col gap-3">
      <Segmented
        label="Preview size"
        value={device}
        onChange={setDevice}
        options={[
          { value: 'phone', label: 'Phone', icon: Smartphone },
          { value: 'desktop', label: 'Desktop', icon: Monitor },
        ]}
        className="self-start"
      />
      <div ref={ref} className="w-full">
        <div
          className="mx-auto overflow-hidden rounded-control border border-line-strong bg-white"
          style={{ width: shownW || '100%', height: height }}
        >
          <iframe
            title={title}
            // Served pages run their own scripts in an opaque origin (no same-origin access to the dashboard). Their
            // form posts to the preview lead route, which shows the thank-you view without creating a lead.
            sandbox={src ? 'allow-scripts allow-forms' : ''}
            referrerPolicy="no-referrer"
            loading="lazy"
            src={src}
            srcDoc={src ? undefined : html}
            style={{ width: frameW, height: height / scale, transform: `scale(${scale})`, transformOrigin: '0 0', border: 0 }}
          />
        </div>
      </div>
    </div>
  );
}

/** The preview address as a path on this origin: the frame then loads from the dashboard's own server. */
export function sameOriginPath(url: string): string {
  try {
    const u = new URL(url, window.location.origin);
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

/**
 * A fresh preview address each time a page is opened (and for each saved version). Not cached: the token inside is
 * only valid for about ten minutes.
 */
function usePreviewAddress(page: LandingPage | null): { data: PagePreviewAddress | null; error: unknown } {
  const [state, setState] = useState<{ key: string | null; data: PagePreviewAddress | null; error: unknown }>({ key: null, data: null, error: null });
  const key = page ? `${page.id}:${page.updatedAt}` : null;
  useEffect(() => {
    if (!page || !key) return;
    let live = true;
    api.pages.preview(page.id).then(
      (data) => live && setState({ key, data, error: null }),
      (error: unknown) => live && setState({ key, data: null, error }),
    );
    return () => {
      live = false;
    };
    // One request per page version: `key` changes exactly when `page` needs a new address.
  }, [key]);
  return state.key === key ? state : { data: null, error: null };
}

/**
 * Preview sheet for a landing page, draft or published: the page as the server renders it, through a ten-minute
 * preview address, so the owner's look is not counted as a visit and trying the form creates no lead.
 */
export function PagePreviewSheet({ page, onClose }: { page: LandingPage | null; onClose: () => void }) {
  const draft = !!page && page.status !== 'published';
  const preview = usePreviewAddress(page);
  return (
    <Sheet open={!!page} onClose={onClose} title={page ? `Preview: ${page.title}` : 'Preview'} className="sm:max-w-3xl!">
      {page ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-ink-3">
            {draft ? (
              'This page is not published, so visitors cannot see it yet. '
            ) : (
              <>
                Live at{' '}
                <a href={page.url} target="_blank" rel="noopener noreferrer" className="break-all text-accent hover:underline">
                  {page.url.replace(/^https?:\/\//, '')}
                  <ExternalLink className="ml-0.5 inline size-3.5" aria-hidden />
                </a>
                .{' '}
              </>
            )}
            Your preview is not counted as a visit, and trying the form here creates no lead.
          </p>
          {preview.data ? (
            <PageFrame src={sameOriginPath(preview.data.url)} title={`Preview of ${page.title}`} />
          ) : preview.error ? (
            <p role="alert" className="text-sm text-bad">
              The preview could not load: {errorMessage(preview.error)}
            </p>
          ) : (
            <Skeleton className="h-[35rem] w-full rounded-control" />
          )}
        </div>
      ) : null}
    </Sheet>
  );
}
