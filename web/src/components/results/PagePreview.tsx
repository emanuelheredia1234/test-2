import { ExternalLink, Monitor, Smartphone } from 'lucide-react';
import { useState } from 'react';
import type { LandingPage } from '../../../../shared/types';
import { api, errorMessage } from '../../lib/api';
import { useElementWidth, useResource } from '../../lib/hooks';
import { Segmented } from '../ui/Segmented';
import { Sheet } from '../ui/Sheet';
import { Skeleton } from '../ui/Skeleton';

const WIDTHS = { phone: 390, desktop: 1280 } as const;

/**
 * A device-sized, scaled-down view of a page in a sandboxed frame. `src` loads the public URL (published pages);
 * `html` previews unpublished HTML inline with every sandbox permission withheld (no scripts, forms or popups).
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
            // Published pages run their own scripts in an opaque origin (no same-origin access to the dashboard);
            // forms stay disabled so a preview never creates a lead.
            sandbox={src ? 'allow-scripts' : ''}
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

/** Preview sheet for a landing page: the live public page when published, else its stored HTML, inert. */
export function PagePreviewSheet({ page, onClose }: { page: LandingPage | null; onClose: () => void }) {
  const draft = !!page && page.status !== 'published';
  const detail = useResource(draft && page ? `page:${page.id}:${page.updatedAt}` : null, (signal) => api.pages.get(page?.id ?? '', signal));
  return (
    <Sheet open={!!page} onClose={onClose} title={page ? `Preview: ${page.title}` : 'Preview'} className="sm:max-w-3xl!">
      {page ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-ink-3">
            {draft ? (
              'This page is not published, so visitors cannot see it yet. The preview shows its HTML with scripts and forms switched off.'
            ) : (
              <>
                The live page at{' '}
                <a href={page.url} target="_blank" rel="noopener noreferrer" className="break-all text-accent hover:underline">
                  {page.url.replace(/^https?:\/\//, '')}
                  <ExternalLink className="ml-0.5 inline size-3.5" aria-hidden />
                </a>
                . Forms are switched off here. Opening the preview counts as one visit.
              </>
            )}
          </p>
          {!draft ? (
            <PageFrame src={page.url} title={`Preview of ${page.title}`} />
          ) : detail.data ? (
            <PageFrame html={detail.data.html} title={`Preview of ${page.title}`} />
          ) : detail.error ? (
            <p role="alert" className="text-sm text-bad">
              The page could not load: {errorMessage(detail.error)}
            </p>
          ) : (
            <Skeleton className="h-[35rem] w-full rounded-control" />
          )}
        </div>
      ) : null}
    </Sheet>
  );
}
