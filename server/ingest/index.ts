import type { Config } from '../config';
import type { Repos } from '../db/repos';
import type { IngestService, ResearchService } from '../deps';
import type { Brain } from '../llm/types';
import { createDefaultFetcher, type Fetcher } from '../research/fetch';
import type { SettingsStore } from '../settings';
import { createLogger, type Logger } from '../util/log';
import { campaignFileSources, generateBrief, minimalBrief, pageSources } from './brief';
import { crawlSite } from './crawl';
import { ingestFile } from './files';

const BRIEF_CRAWL_PAGES = 8;

export function createIngestService(opts: {
  repos: Repos;
  brain: Brain;
  research: ResearchService;
  settings: SettingsStore;
  config: Config;
  fetcher?: (url: string, init?: RequestInit) => Promise<Response>;
  log?: Logger;
}): IngestService {
  const { repos, brain, settings } = opts;
  const log = opts.log ?? createLogger('ingest');
  const fetcher: Fetcher = opts.fetcher ?? createDefaultFetcher(settings);
  const crawlContext = { fetcher, log, blockedDomains: async () => (await settings.get()).blockedDomains };

  const service: IngestService = {
    ingestFile(campaignId, file) {
      return ingestFile({ repos, log }, campaignId, file);
    },

    crawlSite(url, crawlOpts = {}) {
      return crawlSite(crawlContext, url, crawlOpts);
    },

    async buildBrief(meta, campaign, briefOpts = {}) {
      const { signal } = briefOpts;
      const unknowns: string[] = [];
      const pages = campaign.sourceUrl ? pageSources(await service.crawlSite(campaign.sourceUrl, { maxPages: BRIEF_CRAWL_PAGES, signal })) : [];
      if (campaign.sourceUrl && pages.length === 0) {
        unknowns.push(
          `I could not read the website ${campaign.sourceUrl} (it may be offline, need JavaScript or block automated readers). ` +
            'Can you upload a document that describes the product?',
        );
      }
      const files = await campaignFileSources(repos, campaign.id);
      if (pages.length === 0 && files.length === 0) {
        if (!campaign.sourceUrl) unknowns.push('Is there a website or a document that describes the product? Add it to the campaign so I can read it.');
        log.info(`campaign ${campaign.id}: no readable website or files, building a minimal product brief`);
        return minimalBrief(campaign, unknowns);
      }
      log.info(`campaign ${campaign.id}: building the product brief from ${pages.length} web page(s) and ${files.length} file(s)`);
      return generateBrief(brain, meta, campaign, { pages, files }, unknowns, signal);
    },
  };
  return service;
}
