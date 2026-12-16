import type { ProviderId } from '../../shared/types';
import type { Logger } from '../util/log';
import { truncate } from '../util/misc';
import { LlmError } from './types';

/**
 * DEGRADE ONCE AND REMEMBER. A gateway in front of a vendor (Replit AI Integrations) may accept less than the
 * vendor itself: an unknown beta header, a prompt-cache marker or a newer parameter can make it reject the whole
 * request. Every such feature is optional for Rainmaker, so when a request is rejected because of one, the request is
 * sent again without it and the feature is not sent again by this adapter instance (one instance per source and
 * credential). Each drop is logged once, with the gateway's message. Adapters use this only for gateway endpoints:
 * requests made with the owner's own key are never altered.
 */
export interface OptionalFeature<P> {
  id: string;
  /** What is dropped, for the log ("prompt-cache markers"). */
  label: string;
  present(params: P): boolean;
  /** A copy of `params` without the feature. */
  strip(params: P): P;
  /** A rejection message that names this feature. */
  blame: RegExp;
}

/** Gateway wording for "the request carries something I do not accept" without naming what. */
const GENERIC =
  /\bunknown (field|parameter|argument|key|header|property|name)|\bunrecogni[sz]ed\b|\bextra (inputs?|fields?|parameters?|arguments?)\b|\bnot (permitted|allowed)\b|\bunsupported (field|parameter|header|value|option|beta)|\badditional propert|\binvalid beta\b|\bunexpected (field|parameter|argument|key|property)/i;

export interface Degrader<P> {
  /** Sends `params` without the features dropped so far; on a rejection blamed on a feature, once more without it. */
  send<R>(params: P, run: (params: P) => Promise<R>): Promise<R>;
  /** `params` without the features dropped so far. */
  apply(params: P): P;
  /** Labels of the features dropped so far. */
  dropped(): string[];
}

function isRejection(err: unknown): err is LlmError {
  return err instanceof LlmError && err.kind === 'invalid_request' && (err.status === undefined || err.status === 400 || err.status === 422);
}

export function createDegrader<P>(provider: ProviderId, features: OptionalFeature<P>[], log: Logger, scrub: (message: string) => string = (m) => m): Degrader<P> {
  const dropped = new Set<string>();
  const apply = (params: P): P => features.reduce((acc, f) => (dropped.has(f.id) && f.present(acc) ? f.strip(acc) : acc), params);

  return {
    apply,
    dropped: () => features.filter((f) => dropped.has(f.id)).map((f) => f.label),
    async send<R>(params: P, run: (params: P) => Promise<R>): Promise<R> {
      const first = apply(params);
      try {
        return await run(first);
      } catch (err) {
        if (!isRejection(err)) throw err;
        const present = features.filter((f) => !dropped.has(f.id) && f.present(first));
        let culprits = present.filter((f) => f.blame.test(err.message));
        if (culprits.length === 0 && GENERIC.test(err.message)) culprits = present;
        if (culprits.length === 0) throw err;
        const retry = culprits.reduce((acc, f) => f.strip(acc), first);
        const result = await run(retry);
        // Only remembered once the request went through without them: a rejection for another reason keeps them.
        for (const f of culprits) dropped.add(f.id);
        log.warn(
          `${provider} gateway rejected ${culprits.map((f) => f.label).join(' and ')}; sending requests without ${culprits.length === 1 ? 'it' : 'them'} from now on (${truncate(scrub(err.message), 300)})`,
        );
        return result;
      }
    },
  };
}
