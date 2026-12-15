import type { ProductBrief } from '../../../../../shared/types';
import { parseLines } from '../logic';

export type BriefTextKey = 'name' | 'oneLiner' | 'description' | 'category' | 'pricing' | 'offer' | 'tone';
export type BriefListKey =
  | 'audience'
  | 'painPoints'
  | 'benefits'
  | 'features'
  | 'proof'
  | 'differentiators'
  | 'keywords'
  | 'constraints'
  | 'unknowns';

/** Display order and owner-facing names of the brief's list fields. */
export const BRIEF_LISTS: readonly { key: BriefListKey; label: string; hint: string }[] = [
  { key: 'audience', label: 'Who buys it', hint: 'One group of buyers per line.' },
  { key: 'painPoints', label: 'Their problems', hint: 'What hurts before they buy.' },
  { key: 'benefits', label: 'What they get', hint: 'Outcomes, in the buyer’s words.' },
  { key: 'features', label: 'Features', hint: 'What is in the box.' },
  { key: 'proof', label: 'Proof', hint: 'Reviews, numbers, press. Only true things.' },
  { key: 'differentiators', label: 'Why this one', hint: 'What sets it apart from alternatives.' },
  { key: 'keywords', label: 'Search words', hint: 'Words buyers type when they look for it.' },
  { key: 'constraints', label: 'Never claim or do', hint: 'Hard limits for the agent.' },
  { key: 'unknowns', label: 'Questions for you', hint: 'Facts it could not find. Answer them in the fields above, then delete the line.' },
];

export const BRIEF_TEXTS: readonly { key: BriefTextKey; label: string; multiline?: boolean }[] = [
  { key: 'name', label: 'Name' },
  { key: 'oneLiner', label: 'In one line' },
  { key: 'description', label: 'Description', multiline: true },
  { key: 'category', label: 'Category' },
  { key: 'pricing', label: 'Price', multiline: true },
  { key: 'offer', label: 'Offer', multiline: true },
  { key: 'tone', label: 'Tone of voice' },
];

export type BriefDraft = Record<BriefTextKey, string> &
  Record<BriefListKey, string> & { objections: { objection: string; answer: string }[] };

export function emptyBrief(name = ''): ProductBrief {
  return {
    name,
    oneLiner: '',
    description: '',
    category: '',
    audience: [],
    painPoints: [],
    benefits: [],
    features: [],
    pricing: '',
    offer: '',
    proof: [],
    objections: [],
    differentiators: [],
    tone: '',
    keywords: [],
    constraints: [],
    unknowns: [],
  };
}

/** Lists become one-item-per-line text for editing on a phone. */
export function briefToDraft(brief: ProductBrief): BriefDraft {
  const draft = { objections: brief.objections.map((o) => ({ ...o })) } as BriefDraft;
  for (const { key } of BRIEF_TEXTS) draft[key] = brief[key] ?? '';
  for (const { key } of BRIEF_LISTS) draft[key] = (brief[key] ?? []).join('\n');
  return draft;
}

export function draftToBrief(draft: BriefDraft): ProductBrief {
  const brief = emptyBrief();
  for (const { key } of BRIEF_TEXTS) brief[key] = draft[key].trim();
  for (const { key } of BRIEF_LISTS) brief[key] = parseLines(draft[key]);
  brief.objections = draft.objections
    .map((o) => ({ objection: o.objection.trim(), answer: o.answer.trim() }))
    .filter((o) => o.objection || o.answer);
  return brief;
}

/** The server's limits (server/http/routes/campaigns.ts) as owner-facing messages; null when it fits. */
export function briefProblem(brief: ProductBrief): string | null {
  const textMax: Record<BriefTextKey, number> = { name: 200, oneLiner: 500, description: 8000, category: 200, pricing: 3000, offer: 3000, tone: 1000 };
  for (const { key, label } of BRIEF_TEXTS) {
    if (brief[key].length > textMax[key]) return `${label} is too long (at most ${textMax[key].toLocaleString()} characters).`;
  }
  for (const { key, label } of BRIEF_LISTS) {
    const maxItems = key === 'keywords' ? 60 : 40;
    const maxLen = key === 'keywords' ? 100 : 1000;
    if (brief[key].length > maxItems) return `${label}: at most ${maxItems} lines.`;
    if (brief[key].some((x) => x.length > maxLen)) return `${label}: each line can have at most ${maxLen} characters.`;
  }
  if (brief.objections.length > 40) return 'At most 40 objections.';
  return null;
}
