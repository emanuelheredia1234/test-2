import type { Config } from '../config';
import type { CryptoBox } from '../crypto/box';
import type { Repos } from '../db/repos';
import type { MarketingService } from '../deps';
import type { EventBus } from '../events';
import type { Brain } from '../llm/types';
import type { SettingsStore } from '../settings';
import { createLogger, type Logger } from '../util/log';
import type { MarketingContext } from './context';
import { createConversionService } from './conversions';
import { createImageService } from './images';
import { createLeadService } from './leads';
import { createLinkService } from './links';
import { createPageService } from './pages';

/**
 * Everything that faces buyers: hosted landing pages (with the lead-form contract), tracked links, the lead inbox,
 * conversions and generated images. Rate limits are kept in memory (one process).
 */
export function createMarketingService(opts: {
  repos: Repos;
  bus: EventBus;
  brain: Brain;
  box: CryptoBox;
  settings: SettingsStore;
  config: Config;
  publicBaseUrl: () => string;
  log?: Logger;
}): MarketingService {
  const ctx: MarketingContext = {
    repos: opts.repos,
    bus: opts.bus,
    brain: opts.brain,
    box: opts.box,
    settings: opts.settings,
    base: () => opts.publicBaseUrl().replace(/\/+$/, ''),
    log: opts.log ?? createLogger('marketing'),
  };
  return {
    ...createPageService(ctx),
    ...createLeadService(ctx),
    ...createLinkService(ctx),
    ...createConversionService(ctx),
    ...createImageService(ctx),
  };
}
