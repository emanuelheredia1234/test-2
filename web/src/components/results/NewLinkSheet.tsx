import { FileText, Globe, Link2 } from 'lucide-react';
import { useEffect, useId, useState, type FormEvent } from 'react';
import type { Campaign, LandingPage, TrackedLink } from '../../../../shared/types';
import { api } from '../../lib/api';
import { useAsyncAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { Button } from '../ui/Button';
import { Field, Select, TextInput } from '../ui/Field';
import { Segmented } from '../ui/Segmented';
import { Sheet } from '../ui/Sheet';
import { channelLabel, channelSlug, LINK_CHANNELS, linkTarget, type LinkDestination } from './resultsLogic';

type Kind = LinkDestination['kind'];

/**
 * Create a tracked short link by hand (POST /api/links): what it is for, where it will be shared, and where it leads,
 * either one of the campaign's landing pages or any web address. The server applies the same rules as for the agent.
 */
export function NewLinkSheet({
  open,
  onClose,
  campaign,
  pages,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  campaign: Campaign;
  pages: readonly LandingPage[];
  onCreated: (link: TrackedLink) => void;
}) {
  const channelsId = useId();
  const usable = [...pages].filter((p) => p.status !== 'archived').sort((a, b) => Number(b.status === 'published') - Number(a.status === 'published'));
  const [label, setLabel] = useState('');
  const [channel, setChannel] = useState('');
  const [kind, setKind] = useState<Kind>('page');
  const [pageId, setPageId] = useState('');
  const [url, setUrl] = useState('');
  const [touched, setTouched] = useState(false);

  useEffect(() => {
    if (!open) return;
    const first = usable[0];
    setLabel('');
    setChannel('');
    setKind(first ? 'page' : 'url');
    setPageId(first?.id ?? '');
    setUrl(first ? '' : (campaign.ctaUrl ?? ''));
    setTouched(false);
    // Reset only when the sheet opens: a later refresh of the page list must not wipe what the owner typed.
  }, [open]);

  const target = linkTarget(kind === 'page' ? { kind, pageId } : { kind, url }, usable);
  const slug = channelSlug(channel);
  const labelError = label.length > 200 ? 'Keep the label under 200 characters.' : null;
  const chosenPage = kind === 'page' ? usable.find((p) => p.id === pageId) : undefined;

  const create = useAsyncAction(
    () => api.links.create({ campaignId: campaign.id, targetUrl: target.url ?? '', label: label.trim() || undefined, channel: slug || undefined }),
    { errorPrefix: 'The link was not created' },
  );

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (target.error || labelError) return;
    const link = await create.run();
    if (!link) return;
    toast.success('Tracked link created. Copy it from the list.');
    onCreated(link);
    onClose();
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="New tracked link"
      footer={
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={Link2} type="submit" form="new-link" loading={create.busy}>
            Create link
          </Button>
        </div>
      }
    >
      <form id="new-link" className="flex flex-col gap-4" onSubmit={(e) => void submit(e)} noValidate>
        <p className="text-sm text-ink-2">
          A short link for your own post, newsletter or flyer. Every click is counted under its channel, so you can see what brings
          visitors.
        </p>
        <Field label="What it is for" optional error={labelError} hint="To recognise it in the list, e.g. “March newsletter”.">
          {(p) => <TextInput {...p} maxLength={200} autoComplete="off" placeholder="March newsletter" value={label} onChange={(e) => setLabel(e.target.value)} />}
        </Field>
        <Field
          label="Where you will share it"
          optional
          hint={slug ? `Counted as “${channelLabel(slug)}”.` : 'For example facebook, newsletter or flyer. Empty counts as “Other”.'}
        >
          {(p) => (
            <>
              <TextInput
                {...p}
                list={channelsId}
                maxLength={60}
                autoCapitalize="off"
                autoComplete="off"
                spellCheck={false}
                placeholder="newsletter"
                value={channel}
                onChange={(e) => setChannel(e.target.value)}
              />
              <datalist id={channelsId}>
                {LINK_CHANNELS.map((c) => (
                  <option key={c} value={c}>
                    {channelLabel(c)}
                  </option>
                ))}
              </datalist>
            </>
          )}
        </Field>
        <fieldset className="flex flex-col gap-3">
          <legend className="mb-2 text-sm font-medium text-ink">Where it leads</legend>
          {usable.length ? (
            <Segmented
              label="Where it leads"
              value={kind}
              onChange={setKind}
              options={[
                { value: 'page', label: 'Landing page', icon: FileText },
                { value: 'url', label: 'Web address', icon: Globe },
              ]}
              className="w-full sm:w-80"
            />
          ) : null}
          {kind === 'page' && usable.length ? (
            <Field
              label="Landing page"
              error={touched ? target.error : null}
              hint={chosenPage?.status === 'draft' ? 'This page is a draft: publish it before you share the link.' : undefined}
            >
              {(p) => (
                <Select {...p} value={pageId} onChange={(e) => setPageId(e.target.value)}>
                  {usable.map((pg) => (
                    <option key={pg.id} value={pg.id}>
                      {pg.title || `/p/${pg.slug}`}
                      {pg.status === 'draft' ? ' (draft)' : ''}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          ) : (
            <Field label="Web address" error={touched ? target.error : null} hint="Your shop, booking page or any public page.">
              {(p) => (
                <TextInput
                  {...p}
                  type="url"
                  inputMode="url"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  maxLength={2000}
                  placeholder="https://example.com/offer"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  onBlur={() => setTouched(true)}
                />
              )}
            </Field>
          )}
        </fieldset>
      </form>
    </Sheet>
  );
}
