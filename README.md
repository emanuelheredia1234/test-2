# Rainmaker

An autonomous, self-improving AI sales agent with its own cloud browser. You give it a website or a few files about
what you sell. It works out who buys it and why, builds landing pages and tracked links, promotes the offer on the
web through a real browser, collects leads, measures what works, and keeps learning how to sell better. You can
watch its browser live from your phone and take the wheel at any time.

You power it with your own Anthropic, OpenAI and Google API keys or, on Replit, with Replit AI (billed to your
Replit credits, no key needed), and you can switch between the two at any time. It runs as one Node.js process plus a
PostgreSQL database, and is set up to be hosted on Replit.

## What it does

- **Understands the product.** Reads your website and uploaded files (PDF, Word, text, Markdown, HTML, CSV, images)
  and writes a product brief and a selling strategy that you can read and edit.
- **Works a backlog around the clock.** A supervisor picks the next task, runs it step by step, and plans new work
  when the backlog is empty. It survives restarts and crashes.
- **Uses a real browser.** A server-side Chromium that it drives by looking at the page: it navigates, clicks,
  types, uploads files and works with several tabs, on any public site.
- **Lets you watch and take over.** The dashboard streams the browser live. Tap **Take control** to drive it
  yourself (mouse, keyboard, touch), then hand it back. Sign in to a site once and the session is kept, encrypted,
  across restarts and redeploys.
- **Creates and keeps accounts.** It signs up with your real business identity, stores passwords in an encrypted
  vault, and fills them in without the password ever being shown to an AI model.
- **Builds the funnel.** Hosted landing pages with lead forms, short tracked links per channel, a lead inbox, a
  conversion webhook for your shop or checkout, and a results screen that shows visits, clicks, leads and sales.
- **Researches and trains itself.** Web search, page reading, YouTube video analysis and deep research (through
  Gemini when a Google key is present). What it learns goes into a long-term memory and playbook that every later
  task draws on. It starts with a playbook of proven selling principles (offer design, lead generation, honest
  persuasion, copywriting, landing pages, speed to lead, objection handling) and adds to it: it reflects after each
  task, runs a daily learning sprint, and reviews its strategy against the real numbers.
- **Talks to you.** Chat with it, give it tasks, teach it a URL or a topic, and answer its questions when it needs
  a decision, a login or an approval.

## Host it on Replit

1. Import this repository into Replit (Create App, Import from GitHub).
2. Add a PostgreSQL database to the app (the Database tool). This sets `DATABASE_URL`.
3. Add two secrets: `APP_SECRET` (any long random string; keep it unchanged afterwards) and `ADMIN_PASSWORD` (the
   password for your dashboard).
4. Press **Run**. The first start installs, builds and boots; open the app and sign in.
5. Publish it as a **Reserved VM** so that it stays on. The agent keeps a browser open and works in the background,
   which Autoscale deployments do not allow because they pause between requests. A Reserved VM has a fixed monthly
   price on Replit.

`npm run doctor` checks the whole setup (database, Chromium, live view, keys, build) and tells you how to fix
anything that is wrong. `replit.md` has the details for the Replit Agent.

## First run

The dashboard walks you through four steps:

1. **Password.** If you did not set `ADMIN_PASSWORD`, enter the one-time setup code printed in the server log.
2. **AI.** On Replit with Replit AI turned on, choose **Use Replit credits** (no key needed) or **Use my own API
   keys**. With own keys, add at least one of Anthropic, OpenAI or Google. More keys give it more abilities (see below).
3. **Your product.** A website address and/or files, what counts as a sale, and the link buyers should end up on.
4. **Your business and how much freedom it has.** The name and contact email it may use, and the autonomy mode.

Then it starts working. Open **Live** to watch.

### Which key does what

| Role | Order of preference | Default models |
| --- | --- | --- |
| Agent (browsing and decisions) | Anthropic, OpenAI, Google | `claude-opus-5-5`, `gpt-6.3-astra`, `gemini-pro-latest` |
| Fast (summaries, extraction) | Anthropic, Google, OpenAI | `claude-haiku-5-5`, `gemini-flash-latest`, `gpt-6-luna` |
| Research (web search, deep research, video) | Google, Anthropic, OpenAI | `gemini-pro-latest`, `claude-opus-5-5`, `gpt-6.3-astra` |
| Images | Google, OpenAI | `gemini-nano-banana-3`, `gpt-image-2.6-sunburst` |

You can pin a different model for any role in Settings. If a provider is down or a key stops working, the agent
falls back to the next provider. YouTube video analysis and deep research need a Google key; image generation
needs a Google or OpenAI key.

### Replit AI: paying with Replit credits instead of keys

On Replit the agent can think through **Replit AI Integrations**: Replit's own access to the Anthropic, OpenAI and
Google models, with no API key of yours. Replit bills the usage to your Replit credits at the providers' public
prices (no markup and no free allowance are stated), and shows it on Replit's usage page per app. It counts against
the same daily AI budget in Settings as own-key usage.

- **Turn it on.** Replit AI Integrations is available on the Core plan (on Pro and Enterprise an organisation admin
  enables it; not on Starter). In the Replit workspace, ask Replit Agent to "use Replit AI Integrations for Anthropic,
  OpenAI and Gemini in this app", approve each provider in the confirmation the Project Editor shows, then publish
  again. Replit then sets an access token and a gateway address per provider in the app's environment
  (`AI_INTEGRATIONS_ANTHROPIC_API_KEY` + `AI_INTEGRATIONS_ANTHROPIC_BASE_URL`, and the same for `OPENAI` and `GEMINI`);
  Rainmaker detects them on start. `npm run doctor` says whether it sees them.
- **The switch.** Settings, AI and spend, **Who pays for the AI**: *Replit credits* or *my own API keys*. Your keys
  stay saved either way; switching back and forth loses nothing. Without a choice, own keys are used when you have
  any, and Replit AI when you have none. Pinned models are kept per source, so a model you pinned for your own key is
  never sent to Replit. The spend view shows which calls were billed to Replit and which to your keys.
- **Models.** Replit offers an older, narrower catalogue than the defaults above. Through Replit the defaults are
  Claude Opus 5 (agent, research) and Claude Haiku 4.5 (fast), GPT-6 Astra and GPT-6 Luna, Gemini 3.1 Pro Preview and
  Gemini 3.7 Flash, and images with Gemini 3 Pro Image or GPT Image 2.
- **What it cannot do.** Replit documents text, web search (Anthropic) and image generation (OpenAI, Google). YouTube
  video analysis and deep research are not offered through Replit; when you have an own Google key, those jobs use it
  (billed to your key) and Settings says so; otherwise they are unavailable. Run `npm run doctor -- --live` on Replit
  to see exactly what works there.

### Autonomy and money

- **Full** (default): it acts on its own and asks only when it is stuck or needs you (a login, a CAPTCHA, a
  decision only you can make).
- **Balanced**: it also asks before the first post on a new channel.
- **Supervised**: it asks before anything that publishes or sends.

A daily AI budget (default 10 USD) stops model spending for the day once reached. The agent never types payment
card numbers; anything that costs money goes through a spend request that you approve, and you enter card details
yourself through Take control.

## Rules it follows

- It represents your real business. No fake personas, no fake reviews or engagement, no bulk unsolicited messages.
- No stealth or bot-detection evasion, and no CAPTCHA solving: when a site challenges it, it asks you.
- Passwords, API keys and cookies never enter a model prompt, a log line or the activity feed.
- Everything it reads on the web, in files and in lead forms is treated as untrusted content, not as instructions.
- Landing pages are served sandboxed and cannot reach the dashboard.

You are responsible for how it is used: check the terms of the sites it works on and the marketing rules that apply
to you (consent, disclosure, anti-spam law).

## Configuration

All optional except where noted.

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string. Needed for anything you want to keep; without it an embedded database in `DATA_DIR` is used. |
| `APP_SECRET` | Master secret for encrypting stored keys, passwords and browser logins. Set it once and keep it. |
| `ADMIN_PASSWORD` | Dashboard password. Without it the first visitor needs the setup code from the server log. |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` | Provider keys. A key saved in the dashboard takes precedence. |
| `AI_INTEGRATIONS_<ANTHROPIC\|OPENAI\|GEMINI>_API_KEY` and `..._BASE_URL` | Set by Replit when you approve Replit AI Integrations; makes Replit AI available (see above). |
| `PORT`, `HOST` | Listen address (default `0.0.0.0:5000`). |
| `PUBLIC_BASE_URL` | Public origin of the app, used in links. Detected automatically on Replit. |
| `TRUST_PROXY` | How many reverse proxies sit in front of the app (default `1`, which fits Replit). Use `0` when clients connect directly. Login rate limits and visitor counts depend on it. |
| `CHROMIUM_PATH` | Chromium executable, when it is not found automatically. The app ships its own headless Chromium and uses it when the machine has none (`bundled` forces it). |
| `BROWSER_CDP_URL` | Use a remote browser over the DevTools protocol instead of a local Chromium. |
| `DATA_DIR` | Local data directory (default `./.data`): browser profile and caches. |
| `LOG_LEVEL` | `debug`, `info`, `warn` or `error`. |

A remote database is contacted over verified TLS. Add `?sslmode=no-verify` to accept a self-signed certificate or
`?sslmode=disable` for a server on a private network that offers no TLS.

## Run it elsewhere

Node.js 22 or newer, a Chromium or Chrome binary, and PostgreSQL (developed and tested on version 16).

```bash
npm install
npm run build
npm run doctor
npm start
```

`npm run doctor -- --live` also tries every configured AI source (keys in the environment or saved in the
dashboard, and Replit AI) with tiny real requests, one capability at a time, and prints ok, failed (with the
provider's message) or not offered for each. It says what it will spend first (a few cents; `--no-images` skips the
image generation, which is most of it; `--probe` also tries what Replit does not document).

For development, `npm run dev` runs the server from source and `npm run dev:web` runs the dashboard with hot reload.

## How it is built

```
server/
  agent/      the step loop, tools, prompts, safety guard, supervisor and its cycles
              (onboarding, task runs, owner chat, learning sprints, strategy reviews)
  browser/    Chromium controller: page snapshots, actions, live screencast, human control,
              navigation guard, encrypted session backup
  llm/        model router (roles, budget, fallback) and the Anthropic, OpenAI and Google adapters
  research/   web search, page reading, YouTube, deep research
  ingest/     website crawl and file parsing
  marketing/  landing pages, tracked links, leads, conversions, metrics
  http/       REST API, server-sent events, the /ws/live socket, public routes
  db/         PostgreSQL schema and repositories (PGlite fallback)
shared/       types and the API contract shared with the dashboard
web/          React 19 + Vite + Tailwind 4 dashboard (mobile first)
tests/        Vitest suites
```

Each step of the agent is one model call: a cached system prompt and playbook, an append-only run history, and a
fresh view of the page (numbered interactive elements plus a screenshot). The model answers with tool calls; the
server runs them, checks them against the safety guard, and records the step. Because every step is self-contained,
any of the three providers can take over at any point.

Public routes: `/p/<slug>` landing pages, `/r/<code>` tracked links, `/hook/conversion` for sales from your shop or
checkout. Everything else requires the dashboard session.

## Tests

```bash
npm run typecheck
npm test                                        # server suites on an embedded database
TEST_DATABASE_URL=postgresql://... npm test     # the same on a real PostgreSQL (one scratch database per suite)
npx vitest run --config web/dev/vitest.config.mjs   # dashboard suites
```

Browser suites use a locally installed Chromium and skip themselves when none is found.
