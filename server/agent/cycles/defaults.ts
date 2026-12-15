import type { Campaign, ProductBrief, Task, TaskKind } from '../../../shared/types';
import type { Deps } from '../../deps';
import { normalizeTitle } from '../tools/shared';
import { emitTask } from './env';

interface DefaultTask {
  title: string;
  kind: TaskKind;
  priority: number;
  description: string;
}

const STRATEGY_TASK: DefaultTask = {
  title: 'Write the go-to-market strategy',
  kind: 'analysis',
  priority: 90,
  description:
    'Research who buys this product, how they describe the problem, which competitors and alternatives they compare and where they look for solutions (web_search, fetch_url). Then write the strategy with update_strategy: target segment, positioning and offer, the one or two channels to start with and why, a weekly cadence, the metrics to watch and first-month targets. Add the concrete tasks that follow from it with add_task. Done when the strategy is saved.',
};

const FOUNDATION_TASKS: DefaultTask[] = [
  {
    title: 'Publish a landing page with a lead form',
    kind: 'setup',
    priority: 85,
    description:
      'Write a complete landing page for the product: a headline with the result for a specific audience, the problem in the buyer\'s words, how it works, the main benefits, proof taken only from the product brief, an FAQ answering the main objections and one clear call to action. Publish it with save_landing_page (follow the lead-form instructions in that tool), then open the public URL in the browser and check that it renders and the form is there. Done when the page is published and checked; save its slug and URL as a fact memory.',
  },
  {
    title: 'Create tracked links for each placement',
    kind: 'setup',
    priority: 80,
    description:
      'With create_tracked_link, create one tracked link to the landing page for every channel you plan to use (for example "website", "email" and the first community), plus one to the call-to-action URL if the campaign has one. Save the short URLs with their channel as a fact memory so later runs use them instead of raw URLs. Done when the links exist and are saved.',
  },
  {
    title: 'Find where the buyers gather online',
    kind: 'research',
    priority: 75,
    description:
      'Research the communities, directories, marketplaces, newsletters and search queries where the target buyers look for solutions like this one. For each candidate note the audience size, the rules about promotion and how competitors show up there. Save the findings as a research memory, then add tasks with add_task for the best one or two channels. Done when the research memory is saved and the follow-up tasks exist.',
  },
  {
    title: 'Start a value-first presence on the best channel',
    kind: 'engage',
    priority: 60,
    description:
      'Recall the strategy and the channel research first. Pick the single best channel, read its rules, and start contributing: answer real questions helpfully and mention the product with a tracked link only where it fits and is welcome, always as the business. Save a skill memory on how the channel works and add follow-up tasks (with delay_hours) to check replies. Done when the first helpful contributions are live and the follow-ups are scheduled.',
  },
];

/** The default backlog for a campaign whose onboarding run produced no tasks. */
export function defaultTasks(hasStrategy: boolean): DefaultTask[] {
  return hasStrategy ? FOUNDATION_TASKS : [STRATEGY_TASK, ...FOUNDATION_TASKS];
}

/** Add the default tasks that are not already open (same normalised title). Returns the created tasks. */
export async function addDefaultTasks(deps: Pick<Deps, 'repos' | 'bus'>, campaign: Campaign): Promise<Task[]> {
  const { repos } = deps;
  const open = await repos.tasks.list({ campaignId: campaign.id, status: ['todo', 'in_progress', 'blocked'], limit: 500 });
  const existing = new Set(open.map((t) => normalizeTitle(t.title)));
  const created: Task[] = [];
  for (const d of defaultTasks(campaign.strategy.trim().length > 0)) {
    if (existing.has(normalizeTitle(d.title))) continue;
    const task = await repos.tasks.create({
      campaignId: campaign.id,
      title: d.title,
      description: d.description,
      kind: d.kind,
      priority: d.priority,
      createdBy: 'system',
    });
    created.push(task);
    await emitTask(deps, task, `New task: ${task.title}`);
  }
  return created;
}

/** The brief used when no brief could be built: only what the owner typed, plus the questions to ask. */
export function fallbackBrief(campaign: Campaign, reason: string): ProductBrief {
  return {
    name: campaign.name,
    oneLiner: '',
    description: campaign.notes.trim().slice(0, 2000),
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
    unknowns: [
      `I could not build a product brief automatically (${reason}). What do you sell, to whom, at what price, and why do customers choose you?`,
      'Is there a website or a document describing the product that I can read? Add it to the campaign.',
    ],
  };
}
