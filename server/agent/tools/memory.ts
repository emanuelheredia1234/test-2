import type { Memory, MemoryKind } from '../../../shared/types';
import { MEMORY_KINDS } from '../../../shared/types';
import type { Deps } from '../../deps';
import type { AgentTool, ToolContext } from '../types';
import { bool, clip, defineTool, fail, int, normalizeTitle, ok, params, str, strList } from './shared';

export interface MemoryUpsert {
  /** null = global (all campaigns). */
  campaignId: string | null;
  kind: MemoryKind;
  title: string;
  content: string;
  tags?: string[];
  importance?: number;
  source?: string | null;
  createdBy?: Memory['createdBy'];
}

/**
 * Save a memory, or update the existing one with the same kind, scope and normalised title instead of creating a
 * duplicate (an archived match is reactivated). Emits `memory.saved`. Shared with the supervisor's reflection step.
 */
export async function upsertMemory(
  deps: Pick<Deps, 'repos' | 'bus'>,
  input: MemoryUpsert,
  attribution: { runId?: string | null } = {},
): Promise<{ memory: Memory; created: boolean }> {
  const title = input.title.trim().slice(0, 200);
  const key = normalizeTitle(title);
  const candidates = await deps.repos.memories.list({ campaignId: input.campaignId, kinds: [input.kind], status: 'all', limit: 1000 });
  // The owner's own memories are never overwritten by the agent: a same-titled agent memory is kept beside them.
  const mayReplace = (m: Memory) => m.createdBy !== 'owner' || input.createdBy === 'owner';
  const existing = candidates.find((m) => m.campaignId === input.campaignId && normalizeTitle(m.title) === key && mayReplace(m));
  let memory: Memory | null;
  if (existing) {
    memory = await deps.repos.memories.update(existing.id, {
      title,
      content: input.content,
      tags: input.tags,
      importance: input.importance,
      source: input.source,
      status: 'active',
    });
  } else {
    memory = await deps.repos.memories.create({
      campaignId: input.campaignId,
      kind: input.kind,
      title,
      content: input.content,
      tags: input.tags,
      importance: input.importance,
      source: input.source ?? null,
      createdBy: input.createdBy ?? 'agent',
    });
  }
  if (!memory) throw new Error(`Memory ${existing?.id ?? ''} disappeared while saving`);
  await deps.bus.emit({
    type: 'memory.saved',
    level: 'info',
    campaignId: input.campaignId,
    runId: attribution.runId ?? null,
    title: `${existing ? 'Updated' : 'Saved'} ${memory.kind}: ${memory.title}`,
    data: { memory: { id: memory.id, kind: memory.kind, title: memory.title } },
  });
  return { memory, created: !existing };
}

/** The agent's own memories rank at most this high; 5 is left to the owner and the seeded playbook. */
/** The highest importance the agent may give a memory it writes itself (save_memory, reflection); 5 is the owner's. */
export const AGENT_MAX_IMPORTANCE = 4;
export const agentImportance = (n: number | undefined) => (n === undefined ? undefined : Math.max(1, Math.min(AGENT_MAX_IMPORTANCE, Math.round(n))));

function visible(m: Memory, ctx: ToolContext): boolean {
  return m.campaignId === null || m.campaignId === ctx.campaign.id;
}

function header(m: Memory): string {
  const scope = m.campaignId ? 'this campaign' : 'global';
  return `[${m.id}] ${m.kind} · "${m.title}" · ${scope} · importance ${m.importance}${m.source ? ` · source: ${clip(m.source, 120)}` : ''}${m.status === 'archived' ? ' · ARCHIVED' : ''}`;
}

const recall = defineTool<{ query: string; kind?: MemoryKind; limit?: number }>({
  name: 'recall',
  group: 'memory',
  description:
    'Search your long-term memory (this campaign plus global knowledge): playbook principles, lessons from past results, skills (how-tos for specific sites), facts about the business and owner, research reports. Search before working on a site or channel and before planning; use a few distinctive words.',
  parameters: params(
    {
      query: str('Words to search for, e.g. "reddit posting rules" or "pricing objection".'),
      kind: str('Only this kind of memory.', MEMORY_KINDS),
      limit: int('Maximum results (default 6, at most 12).'),
    },
    ['query'],
  ),
  async run(args, ctx) {
    const { repos } = ctx.deps;
    const limit = Math.min(Math.max(args.limit ?? 6, 1), 12);
    const found = await repos.memories.search({ query: args.query, campaignId: ctx.campaign.id, kinds: args.kind ? [args.kind] : undefined, limit });
    if (found.length === 0) return ok(`Nothing in memory matches "${args.query}". Try other words or a broader kind.`);
    await repos.memories.touch(found.map((m) => m.id));
    const per = Math.floor(5400 / found.length);
    const body = found.map((m) => {
      const text = m.content.length > per ? `${m.content.slice(0, per)}… (read_memory for the rest)` : m.content;
      return `${header(m)}\n${text}`;
    });
    return ok(body.join('\n\n'));
  },
});

const readMemory = defineTool<{ id: string; offset?: number }>({
  name: 'read_memory',
  group: 'memory',
  description: 'Read the full text of one memory by id (long research reports come in pages; pass offset to continue).',
  parameters: params({ id: str('Memory id, e.g. "mem_k2m9p4q7ab".'), offset: int('Character offset to continue from (default 0).') }, ['id']),
  async run(args, ctx) {
    const m = await ctx.deps.repos.memories.get(args.id);
    if (!m || !visible(m, ctx)) return fail(`No memory ${args.id}.`);
    await ctx.deps.repos.memories.touch([m.id]);
    const offset = Math.max(0, args.offset ?? 0);
    const size = 5200;
    const part = m.content.slice(offset, offset + size);
    const end = offset + part.length;
    const more = end < m.content.length ? `\n\n[characters ${offset}-${end} of ${m.content.length}; call read_memory with offset ${end} for more]` : '';
    return ok(`${header(m)}\ntags: ${m.tags.join(', ') || '-'} · used ${m.uses}× · updated ${m.updatedAt.slice(0, 10)}\n\n${part}${more}`);
  },
});

const saveMemory = defineTool<{
  kind: MemoryKind;
  title: string;
  content: string;
  tags?: string[];
  importance?: number;
  source?: string;
  scope?: 'campaign' | 'global';
}>({
  name: 'save_memory',
  group: 'memory',
  description:
    'Store durable knowledge for future runs. Saving the same kind and title again updates that memory instead of duplicating it. Kinds: playbook (selling principles distilled from sources, in your own words), lesson (what worked or failed in your own results, with numbers), skill (step-by-step how-to for a specific site or workflow, including selectors/labels, limits and pitfalls), fact (business facts and owner preferences), research (reports), note. Use scope "global" only for knowledge that applies to any product (e.g. how a website works); default is this campaign.',
  parameters: params(
    {
      kind: str('Memory kind.', MEMORY_KINDS),
      title: str('Short, specific, searchable title, e.g. "Posting a link post on LinkedIn".'),
      content: str('The knowledge itself: specific and actionable, under ~300 words.'),
      tags: strList('A few lowercase keywords (site, channel, topic).'),
      importance: int(`1 (minor) to ${AGENT_MAX_IMPORTANCE} (core principle). Default 3. (5 is reserved for the owner.)`),
      source: str('Where it came from: URL, book, "own results run_x", "owner".'),
      scope: str('"campaign" (default) or "global".', ['campaign', 'global']),
    },
    ['kind', 'title', 'content'],
  ),
  async run(args, ctx) {
    if (!args.title.trim() || !args.content.trim()) return fail('Both title and content must contain text.');
    if (args.content.length > 20000) return fail('Content is too long (max 20,000 characters). Distil it to what is worth remembering.');
    const { memory, created } = await upsertMemory(
      ctx.deps,
      {
        campaignId: args.scope === 'global' ? null : ctx.campaign.id,
        kind: args.kind,
        title: args.title,
        content: args.content.trim(),
        tags: args.tags,
        importance: agentImportance(args.importance),
        source: args.source,
      },
      { runId: ctx.run.id },
    );
    return ok(`${created ? 'Saved' : 'Updated existing'} ${memory.kind} [${memory.id}] "${memory.title}" (${memory.campaignId ? 'this campaign' : 'global'}).`);
  },
});

const updateMemory = defineTool<{ id: string; title?: string; content?: string; tags?: string[]; importance?: number; archive?: boolean }>({
  name: 'update_memory',
  group: 'memory',
  description:
    'Correct or refine a memory, change its importance, or archive it when it turned out to be wrong or outdated (archive=false restores it). Prefer updating over saving a near-duplicate.',
  parameters: params(
    {
      id: str('Memory id.'),
      title: str('New title.'),
      content: str('New full content (replaces the old text).'),
      tags: strList('New tags (replace the old ones).'),
      importance: int(`1-${AGENT_MAX_IMPORTANCE}.`),
      archive: bool('true archives the memory, false restores it.'),
    },
    ['id'],
  ),
  async run(args, ctx) {
    const { repos, bus } = ctx.deps;
    const m = await repos.memories.get(args.id);
    if (!m || !visible(m, ctx)) return fail(`No memory ${args.id}.`);
    if (m.createdBy === 'owner') {
      return fail(`[${m.id}] was written by the owner, so you cannot change or archive it. If it looks wrong or outdated, ask the owner (ask_owner) and save your own note beside it.`);
    }
    const updated = await repos.memories.update(m.id, {
      title: args.title?.trim() || undefined,
      content: args.content?.trim() || undefined,
      tags: args.tags,
      importance: agentImportance(args.importance),
      status: args.archive === undefined ? undefined : args.archive ? 'archived' : 'active',
    });
    if (!updated) return fail(`Memory ${args.id} could not be updated.`);
    await bus.emit({
      type: 'memory.saved',
      campaignId: updated.campaignId,
      runId: ctx.run.id,
      title: `${args.archive ? 'Archived' : 'Updated'} ${updated.kind}: ${updated.title}`,
      data: { memory: { id: updated.id, kind: updated.kind, title: updated.title } },
    });
    return ok(`${args.archive ? 'Archived' : 'Updated'} [${updated.id}] "${updated.title}" (importance ${updated.importance}, ${updated.status}).`);
  },
});

export const MEMORY_TOOLS: AgentTool[] = [recall, readMemory, saveMemory, updateMemory];
