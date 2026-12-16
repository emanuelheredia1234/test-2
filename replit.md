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

Node.js 22 or newer is required. There is no separate dev server to run: the one Node process serves the API, the
WebSocket live view and the built dashboard on a single port.

## What the app needs

1. **PostgreSQL.** Create the Replit PostgreSQL database so that `DATABASE_URL` is set, both in the workspace and in
   the published app. The server creates and upgrades its own tables on start; there is no migration command to run.
   Without `DATABASE_URL` it falls back to an embedded database on the local disk, which a published app loses on
   every redeploy.
2. **Chromium.** The system package `chromium` from Nix (use the newest stable Nix channel available, so that the
   browser is as recent as possible). The server finds `chromium` on `PATH`; `CHROMIUM_PATH` overrides the lookup.
   Do not run `playwright install`. The browser code is tested against Chromium 131 and Chromium 158, so any
   Chromium from the `stable-24_11` channel or newer is fine (this app runs on `stable-25_11`, Chromium 159).
3. **Secrets.**
   - `APP_SECRET`: a long random string. It encrypts the stored API keys, account passwords and browser logins, so it
     must stay the same for the life of the app.
   - `ADMIN_PASSWORD`: the dashboard password. Optional: without it, the first visitor sets the password using the
     one-time setup code printed in the server log (`First-run setup code: ...`).
   - Optional: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`. The owner can also add these in the dashboard.
4. **Publishing as a Reserved VM.** The agent works in the background around the clock, keeps a browser open and
   holds WebSocket and event-stream connections. Autoscale pauses the app between requests, which stops all of that.
   Build command: `npm install && npm run build`. Run command: `npm run start`. Port 5000 mapped to 80.

## Checking that it works

Run `npm run doctor` after `npm run build`. It checks Node, the data directory, the database connection, that
Chromium launches, renders, takes a screenshot and streams a live-view frame, the provider keys, and the dashboard
build. Every `[FAIL]` line comes with a hint; fix those before publishing. `GET /healthz` answers `{"ok":true}` once
the server is up.

If the Chromium check fails:
- "No Chromium browser was found": add the `chromium` Nix package, or set `CHROMIUM_PATH` to the executable.
- Chromium starts but the check reports protocol errors: the Nix Chromium is older than version 131. Move to a
  newer Nix channel; if none is available, install the `playwright-core` release that matches the installed
  browser (`chromium --version` shows it).
- As a last resort the owner can point the app at a hosted browser instead: the `BROWSER_CDP_URL` secret, or
  Settings, Browser in the dashboard.

## Layout

`server/` (Express 5 API, agent loop, browser controller, model providers, database), `shared/` (types shared with
the dashboard), `web/` (React 19, Vite, Tailwind 4), `tests/` (Vitest). Data that must survive lives in PostgreSQL;
`.data/` holds only the browser profile and caches.
