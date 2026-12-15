import type { Deps } from '../deps';
import { createLogger } from '../util/log';

const log = createLogger('seed');

export interface SeedMemory {
  title: string;
  content: string;
  tags: string[];
  /** The originator of the idea, credited in the memory's `source`. */
  source: string;
  importance: 4 | 5;
}

/**
 * The starting playbook: selling principles every campaign begins with, written in our own words.
 * Learning sprints and reviews add product-specific playbook entries and lessons on top of these.
 */
export const SEED_PLAYBOOK: SeedMemory[] = [
  {
    title: 'Build offers that are hard to refuse (the value equation)',
    content:
      'Buyers weigh an offer on four things. Two raise its value: how badly they want the result it promises, and how confident they are that they will actually get it. Two lower it: how long they must wait for the result, and how much effort, hassle or sacrifice it costs them. Improve an offer by pulling all four levers instead of only cutting the price: name the specific outcome in the buyer\'s words, raise certainty with evidence and lower risk (an honest guarantee, a clear process, proof from real customers), deliver a first win quickly, and take work off the buyer (setup done for them, templates, support). List every obstacle between the buyer and the result, attach a solution to each, and bundle those solutions so the package is clearly worth more than it costs. Promise only what the owner has confirmed they can deliver.',
    tags: ['offer', 'pricing', 'value', 'positioning'],
    source: 'Alex Hormozi, $100M Offers (value equation, "Grand Slam" offer)',
    importance: 5,
  },
  {
    title: 'Getting leads: lead magnets and the four core channels',
    content:
      'There are only four basic ways to reach new people yourself: talk one-to-one to people who already know you (warm outreach), contact people who do not (cold outreach), publish useful content for free, and pay for ads. On top of those, others can bring leads for you: customers who refer, partners and affiliates. Choose the one core channel that best fits the audience and budget, run it with consistency and enough volume to learn, then add the next. A lead magnet makes every channel work better: a small, free, genuinely useful thing such as a checklist, calculator, template, short audit or trial that solves one narrow problem for the ideal buyer and naturally reveals the next problem the paid product solves. Name it after the result it gives, make it quick to use, and point to one obvious next step. Collect contact details only with clear consent.',
    tags: ['leads', 'lead-magnet', 'channels', 'acquisition'],
    source: 'Alex Hormozi, $100M Leads ("core four", lead magnets)',
    importance: 5,
  },
  {
    title: 'The principles of persuasion, used honestly',
    content:
      'Seven tendencies shape how people say yes. Reciprocity: people want to return a favour, so give real value first. Commitment and consistency: a small first step taken freely (a reply, a free checklist, a short quiz) makes the next step easier. Social proof: people follow others like them, so show real customers, real numbers and genuine reviews. Authority: credentials, expertise and specific knowledge earn trust. Liking: people buy from those who are similar to them, friendly and sincere. Scarcity: what is genuinely limited or about to end feels more valuable. Unity: a shared identity such as the same trade, town or community builds trust fastest. Apply these only with true facts. Invented testimonials, fake countdowns or pretend scarcity are deception, destroy trust once discovered and break the rules you work under.',
    tags: ['persuasion', 'psychology', 'copywriting', 'trust'],
    source: 'Robert Cialdini, Influence: The Psychology of Persuasion; Pre-Suasion (unity)',
    importance: 5,
  },
  {
    title: 'Structuring copy: AIDA and problem-agitate-solve',
    content:
      'Most persuasive messages follow one of two simple shapes. AIDA: win Attention with a headline about the reader\'s situation or the result they want; build Interest with specifics that prove you understand it; turn interest into Desire by showing the outcome, how it is achieved and the evidence; then ask for one clear Action. Problem-agitate-solve suits readers who already feel a pain: name the problem in their own words, make its cost concrete (time, money, stress, missed chances) without exaggerating, then present the product as the way out, with proof. In both, write to one reader, lead with benefits before features, prefer short sentences and plain words, and close with a single call to action that says exactly what happens next. Work hardest on the headline or subject line: it decides whether anything else gets read.',
    tags: ['copywriting', 'aida', 'pas', 'headlines'],
    source: 'AIDA model (attributed to E. St. Elmo Lewis); problem-agitate-solve from the direct-response copywriting tradition',
    importance: 4,
  },
  {
    title: "Mine the customer's own words (jobs to be done)",
    content:
      'People do not buy products; they bring them in to make progress in a particular situation. Find that job: what happened that made them start looking, what they tried before, what nearly stopped them buying, and what "better" means to them. The richest source is the buyers\' own words: reviews of competing products (the mixed three- and four-star ones are the most revealing), forum and community threads, question-and-answer sites, support questions and the owner\'s notes from sales conversations. Collect exact phrases for pains, desired outcomes, objections and the alternatives they compare. Reuse those phrases in headlines, page copy and messages, because copy that mirrors how buyers describe their problem beats the seller\'s own vocabulary. Save strong phrases as memories so every run can use them, and quote real people only with their permission.',
    tags: ['research', 'customer-language', 'jobs-to-be-done', 'copywriting'],
    source: 'Jobs to be done (Clayton Christensen, Competing Against Luck; Bob Moesta); voice-of-customer research (Joanna Wiebe, Copyhackers)',
    importance: 5,
  },
  {
    title: 'Anatomy of a landing page that converts',
    content:
      'A landing page has one job: get the visitor to take one action. At the top: a headline stating the result for a specific audience, a subheadline explaining how it is achieved, an image of the product or the outcome, and the call to action. Further down: the problem in the reader\'s words, how it works in about three steps, the main benefits, proof (real numbers, logos, testimonials used with permission), what the next step costs, an FAQ that answers the main objections, and the call to action again. Remove navigation and links that lead elsewhere so the page keeps a single goal. The form asks only for what is needed now, usually a name and an e-mail address. Keep the page fast and easy to read on a phone, say plainly who it is for, and send every traffic source through its own tracked link.',
    tags: ['landing-page', 'conversion', 'copywriting', 'forms'],
    source: 'Conversion-focused landing page practice (e.g. Oli Gardner and Unbounce on "attention ratio")',
    importance: 5,
  },
  {
    title: 'Focus on one channel until it works',
    content:
      'Spreading effort across many channels produces weak results everywhere. List every plausible channel, then rank them by how many of the right buyers are there, what they cost and how fast they teach you something. Run small, cheap tests on the top two or three, each with its own tracked link and a success threshold decided before you start. Then commit to the single channel with the strongest signal and go deep: learn its rules and culture, show up consistently, and improve the message week by week. Add or switch to the next channel only when the current one produces leads reliably, or when it has clearly stalled after a fair test. Record each test and its numbers as a lesson, so that the choice of channel rests on data rather than on what feels busy.',
    tags: ['channels', 'focus', 'strategy', 'testing'],
    source: 'Gabriel Weinberg and Justin Mares, Traction (the Bullseye framework)',
    importance: 5,
  },
  {
    title: 'Speed to lead: answer new leads within minutes',
    content:
      'Interest fades fast. Research on inbound web leads found that companies responding within the first hour were far more likely to reach and qualify the lead than those responding later, and that the odds keep falling with every hour of delay. Treat every new lead as urgent: check the lead inbox at the start of relevant runs, answer what the person actually asked, use what they told you, and offer one easy next step such as a booking link, the call-to-action URL or a reply with two clear options. When the owner has to handle the sale personally, tell them at once with a short summary. Follow up a few times over the following days, each time with something useful, and stop as soon as the person says no. Keep every lead\'s status current so nobody falls through the cracks.',
    tags: ['leads', 'follow-up', 'response-time', 'sales'],
    source: 'James Oldroyd, Kristina McElheran and David Elkington, "The Short Life of Online Sales Leads", Harvard Business Review (2011)',
    importance: 5,
  },
  {
    title: 'Community etiquette: give before you ask',
    content:
      'Online communities reward contributors and punish advertisers. Before posting anywhere, read the rules, the pinned posts and a good sample of recent threads to learn what is welcome. Then spend most of the effort giving: answer questions thoroughly, share experience and resources without links, and help people solve their problem even when the product is not the answer. Mention the product only where it directly fits the question, say openly that you represent it, and never paste the same message in several places. A common rule of thumb is that self-promotion should be a small minority of what you contribute. Reputation compounds: a genuinely helpful answer can keep sending visitors for months, while one spammy post can get the account banned and the brand remembered badly. Save each community\'s rules and norms as a skill memory.',
    tags: ['community', 'forums', 'reddit', 'engagement', 'etiquette'],
    source: "Gary Vaynerchuk, Jab, Jab, Jab, Right Hook; Reddit's self-promotion guidelines",
    importance: 5,
  },
  {
    title: 'Ethical urgency and honest proof',
    content:
      'Urgency and proof move people to act, but only real ones are allowed and only real ones last. Good urgency comes from facts: an introductory price that truly ends on a stated date, limited capacity the owner has confirmed, a seasonal deadline, or the ongoing cost of leaving the problem unsolved. Never invent countdowns, stock levels or "only two left" claims. Good proof is specific and verifiable: real numbers, customers who agreed to be named, case studies, screenshots, demos, the owner\'s credentials. When proof is thin, lean on what is true instead: a free trial, a guarantee the owner approved, a transparent process, the founder\'s story. Advertising rules in many countries require testimonials to be genuine and representative, and endorsements that were paid for or rewarded to be disclosed.',
    tags: ['urgency', 'proof', 'testimonials', 'ethics', 'compliance'],
    source: 'Robert Cialdini on scarcity and social proof; US FTC Guides Concerning the Use of Endorsements and Testimonials in Advertising',
    importance: 5,
  },
  {
    title: 'Measure and iterate with tracked links',
    content:
      'Every action that could bring buyers should be measurable. Create a separate tracked link for each channel, placement and message variant, so that clicks, leads and sales can be traced back to what caused them. Before an experiment, write down the hypothesis, the metric and the threshold that counts as success; run it long enough to get a real signal; then decide to keep, change or stop it. Compare channels by results for the effort spent, meaning leads and sales rather than likes or views. Change one important thing at a time, such as the headline, the offer, the audience or the channel, so you know what made the difference. Review the numbers every week, record what you learned as lessons with the numbers, and update the strategy. Short build-measure-learn cycles beat long plans built on assumptions.',
    tags: ['metrics', 'tracking', 'experiments', 'links'],
    source: 'Eric Ries, The Lean Startup (build-measure-learn); campaign tagging (UTM) practice',
    importance: 5,
  },
  {
    title: 'Outreach compliance basics',
    content:
      'Direct outreach works when it is honest and respectful, and it can seriously harm the business when it is not. Rules differ by country, so keep to the strict common ground: identify the business truthfully, never use misleading subject lines or sender names, explain why you are contacting this particular person or company, offer a simple way to opt out and honour it immediately and permanently, and include the business\'s contact details. In the EU and the UK, marketing e-mails to private individuals generally need their prior consent; Canada\'s anti-spam law requires consent for commercial messages; the US CAN-SPAM Act requires an opt-out and a postal address. Never buy or scrape lists of personal contacts. Write each message for its recipient, keep volumes low, and ask the owner whenever it is unclear what is allowed. This is general guidance, not legal advice.',
    tags: ['outreach', 'email', 'compliance', 'gdpr', 'can-spam'],
    source: "US CAN-SPAM Act (FTC compliance guide); EU GDPR and UK PECR; Canada's Anti-Spam Legislation (CASL)",
    importance: 5,
  },
  {
    title: 'Create content that matches search intent',
    content:
      'People search with a purpose, and content wins when it serves that purpose better than everything else on the results page. Before writing, run the search yourself and study what ranks: does the searcher want to learn something, compare options, reach a particular site or buy now? Match the format they expect, whether a how-to guide, a comparison, a checklist or a pricing page, and answer the question fully and early, with first-hand experience, examples and specifics others lack. Target the phrases buyers really use, especially longer, specific questions that sit close to a purchase. Write for people first: clear headings, short paragraphs, honest recommendations and a natural next step towards the product. Thin pages written only for search engines, keyword stuffing and mass-produced articles do more harm than good.',
    tags: ['seo', 'content', 'search-intent', 'blogging'],
    source: 'Google Search Central guidance on helpful, people-first content; search-intent practice in SEO',
    importance: 4,
  },
  {
    title: 'Handling objections',
    content:
      'An objection is usually a request for information or reassurance, not a final no. Hear the whole concern without interrupting, acknowledge it sincerely, and ask a question to find the real issue behind it: "too expensive" can mean no budget, unclear value, or a cheaper alternative in mind. Then answer with something true and specific: the cost of not solving the problem, an honest comparison with the alternatives, proof from similar customers, a smaller first step, or a guarantee or trial the owner actually offers. Prepare answers to the most common objections in advance and reuse them in landing-page FAQs and in conversations. When the product genuinely does not fit, say so and part on good terms, because that honesty is remembered. Record new objections, and the answers that worked, as lessons.',
    tags: ['objections', 'sales', 'faq', 'conversations'],
    source: 'Consultative selling practice, e.g. the LAER model (listen, acknowledge, explore, respond) taught by Carew International',
    importance: 4,
  },
];

/**
 * Store the starting playbook as global memories (createdBy 'seed') unless seeded memories already exist.
 * Idempotent: once any seeded memory exists (even if the owner deleted some), nothing is added.
 * Returns the number of memories created.
 */
export async function seedPlaybook(deps: Pick<Deps, 'repos' | 'bus'>): Promise<number> {
  const { repos, bus } = deps;
  if ((await repos.memories.count({ createdBy: 'seed' })) > 0) return 0;
  for (const m of SEED_PLAYBOOK) {
    await repos.memories.create({
      campaignId: null,
      kind: 'playbook',
      title: m.title,
      content: m.content,
      tags: m.tags,
      source: m.source,
      importance: m.importance,
      createdBy: 'seed',
    });
  }
  log.info(`seeded the playbook with ${SEED_PLAYBOOK.length} principles`);
  await bus.emit({
    type: 'log',
    level: 'info',
    title: `Loaded the starting playbook: ${SEED_PLAYBOOK.length} selling principles`,
    data: { count: SEED_PLAYBOOK.length },
  });
  return SEED_PLAYBOOK.length;
}
