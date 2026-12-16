# Rainmaker on Replit

Rainmaker is a complete, tested application: an autonomous AI sales agent with its own server-side Chromium browser,
a React dashboard, and a PostgreSQL database. **Run it as it is.** Do not rewrite or restructure it, do not swap its
build tooling, and do not add a framework or an ORM. README.md explains the product; this file is what matters for
hosting it here.

## Commands

| What | Command |
| --- | --- |
| Install | `npm install` |
| Build (dashboard to `dist/web`, server to `dist/server`) | `npm run build` |
| Start (listens on `0.0.0.0:$PORT`, default 5000) | `npm run start` |
| Build and start (the Run button) | `npm run replit` |
| Self-check after a build | `npm run doctor` |
| Live check of the AI (tiny real requests, a few cents) | `npm run build:server && npm run doctor -- --live` |

Node.js 22 or newer is required. There is no separate dev server to run: the one Node process serves the API, the
WebSocket live view and the built dashboard on a single port.

## What the app needs

1. **PostgreSQL.** Create the Replit PostgreSQL database so that `DATABASE_URL` is set, both in the workspace and in
   the published app. The server creates and upgrades its own tables on start; there is no migration command to run.
   Without `DATABASE_URL` it falls back to an embedded database on the local disk, which a published app loses on
   every redeploy.
2. **Chromium.** Nothing to install. The app ships its own headless Chromium (the `@sparticuz/chromium` npm
   package, unpacked into the temp folder on first use) and uses it whenever the machine has no browser, which is
   the case inside a published Replit app: the Chromium in the workspace's `/repl/tools/bin` does not exist there,
   and Nix packages did not reach the published machine either. Do not set `CHROMIUM_PATH` to a workspace or
   `/nix/store` path; leave it unset (or set it to `bundled`). Do not run `playwright install`.
3. **Secrets.**
   - `APP_SECRET`: a long random string. It encrypts the stored API keys, account passwords and browser logins, so it
     must stay the same for the life of the app.
   - `ADMIN_PASSWORD`: the dashboard password. Optional: without it, the first visitor sets the password using the
     one-time setup code printed in the server log (`First-run setup code: ...`).
   - Optional: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`. The owner can also add these in the dashboard.
4. **Replit AI Integrations (optional).** Lets the owner pay for the AI with Replit credits instead of their own keys.
   When the owner asks for it, set up Replit-managed AI for **Anthropic, OpenAI and Gemini** in this app (the owner
   approves each provider in the Project Editor). That only has to put the integration's variables in the
   environment (`AI_INTEGRATIONS_<PROVIDER>_API_KEY` and `AI_INTEGRATIONS_<PROVIDER>_BASE_URL`); **do not add an SDK,
   a client module or any code**: Rainmaker already has its own adapters (server/llm/) and detects the variables on
   start (server/llm/replit.ts). Republish afterwards so the deployment has them too. The owner then picks Replit
   credits or own keys in Settings, AI and spend; own keys stay saved either way. Usage is billed to the owner's
   Replit credits at the providers' prices and counts against the app's daily AI budget.
5. **Publishing as a Reserved VM.** The agent works in the background around the clock, keeps a browser open and
   holds WebSocket and event-stream connections. Autoscale pauses the app between requests, which stops all of that.
   Build command: `npm install && npm run build`. Run command: `npm run start`. Port 5000 mapped to 80.

## Checking that it works

Run `npm run doctor` after `npm run build`. It checks Node, the data directory, the database connection, that
Chromium launches, renders, takes a screenshot and streams a live-view frame, the provider keys, and the dashboard
build. Every `[FAIL]` line comes with a hint; fix those before publishing. `GET /healthz` answers `{"ok":true}` once
the server is up.

`npm run doctor -- --live` additionally sends tiny real requests through every configured AI source, including
Replit AI Integrations, one capability at a time (plain text, JSON, tool call, image input, web search, image
generation, video analysis, model list), after printing what it will spend. Each line is `[ ok ]`, `[FAIL]` with the
provider's message (tokens and addresses removed) or `[ -- ]` not offered; `[info]` lines list request features the
gateway rejected and the adapter stopped sending. Run it in the workspace shell (the integration's gateway is only
reachable from inside the app) and keep its output: it is how the adapters get adjusted to Replit's gateway.

If the Browser check fails:
- "The bundled browser could not be prepared": run `npm install` again (the `@sparticuz/chromium` package must be in
  `node_modules`), and make sure the temp folder is writable and has about 300 MB free.
- The browser unpacks but does not start: the log line names the missing library or the error. The bundled browser
  needs only the C library of the machine; everything else comes with it.
- As a last resort the owner can point the app at a hosted browser instead: the `BROWSER_CDP_URL` secret, or
  Settings, Browser in the dashboard.

## Layout

`server/` (Express 5 API, agent loop, browser controller, model providers, database), `shared/` (types shared with
the dashboard), `web/` (React 19, Vite, Tailwind 4), `tests/` (Vitest). Data that must survive lives in PostgreSQL;
`.data/` holds only the browser profile and caches.
