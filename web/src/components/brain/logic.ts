import { BookOpen, FlaskConical, Lightbulb, NotebookPen, Pin, Wrench, type LucideIcon } from 'lucide-react';
import type { Memory, MemoryKind } from '../../../../shared/types';
import { hostOf } from '../../lib/format';

export interface KindMeta {
  /** Singular, for badges and forms. */
  label: string;
  /** Plural, for the filter chips. */
  plural: string;
  icon: LucideIcon;
  body: string;
}

export const KIND_META: Record<MemoryKind, KindMeta> = {
  playbook: { label: 'Playbook', plural: 'Playbook', icon: BookOpen, body: 'Selling principles from books, videos and research.' },
  lesson: { label: 'Lesson', plural: 'Lessons', icon: Lightbulb, body: 'What it learned from its own results.' },
  skill: { label: 'Skill', plural: 'Skills', icon: Wrench, body: 'Step-by-step how-tos for sites and workflows.' },
  fact: { label: 'Fact', plural: 'Facts', icon: Pin, body: 'Durable facts about your business and preferences.' },
  research: { label: 'Research', plural: 'Research', icon: FlaskConical, body: 'Longer research reports.' },
  note: { label: 'Note', plural: 'Notes', icon: NotebookPen, body: 'Anything else worth keeping.' },
};

/** Where a memory came from, in the owner's words. */
export function originOf(m: Pick<Memory, 'createdBy'>): string {
  if (m.createdBy === 'seed') return 'Built in';
  if (m.createdBy === 'owner') return 'Taught by you';
  return 'Learned by the agent';
}

/** 5 = core principle, shown as "Core"; the rest as "Importance n of 5". */
export const CORE_IMPORTANCE = 5;

export function importanceText(n: number): string {
  return n >= CORE_IMPORTANCE ? 'Core principle' : `Importance ${n} of 5`;
}

/** A source that is a web address gets a link; anything else ("own experience", a book title) stays text. */
export function sourceLink(source: string | null): { href: string; label: string } | null {
  if (!source) return null;
  const trimmed = source.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return { href: url.toString(), label: hostOf(url.toString()) };
  } catch {
    return null;
  }
}

export function isYoutubeUrl(url: string): boolean {
  const host = hostOf(url).toLowerCase();
  return host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com');
}

/** "growth, reddit , Growth" → ["growth", "reddit"]: trimmed, de-duplicated (case-insensitive), ≤ 12 of ≤ 40 chars. */
export function parseTags(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(',')) {
    const tag = raw.trim().slice(0, 40);
    if (tag && !out.some((t) => t.toLowerCase() === tag.toLowerCase())) out.push(tag);
  }
  return out.slice(0, 12);
}

/** Counts per kind, for the filter chips. */
export function countByKind(list: readonly Memory[]): Record<MemoryKind | 'all', number> {
  const counts = { all: list.length, playbook: 0, lesson: 0, skill: 0, fact: 0, research: 0, note: 0 };
  for (const m of list) counts[m.kind] += 1;
  return counts;
}
