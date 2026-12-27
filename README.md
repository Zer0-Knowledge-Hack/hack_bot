# hack_bot

Multi-team Telegram "team secretary" bot running on **Cloudflare Workers**, **Hono**, **grammY**, **D1**, **Queues**, **Workers AI**, and **Browser Rendering**.

## Capabilities

| Area | Features |
|------|----------|
| **Teams & Profiles** | Multi-team registration (`/setup`, `/join`), role management (`/promote`, `/demote`), data channel binding (`/datachannel`), and AES-GCM-256 encrypted member profiles (`/profile`). |
| **GitHub Alerts** | Org/repo linking to Telegram forum topics (`/linkrepo`, `/unlinkrepo`, `/repos`) and HMAC-verified `/github/webhook` delivery. |
| **Hackathon Analysis** | Async URL analysis (`/hackathon`, `/hackathons`, `/unlinkhackathon`) via Cloudflare Queues, static/Puppeteer page fetching, and Workers AI extraction. |
| **Natural Language & Feedback Inbox** | Natural language intent routing, voice-note transcription via Workers AI Whisper STT, and D1-backed feedback capture, listing, synthesis, and archiving. |
| **ClickUp** | Per-user account connection in private chat (`/clickup`, `/clickup_disconnect`), own open tasks (`/mytasks` or natural language, delivered in private), task creation with confirmation (`/task` or natural language), admin setup (`/clickup_workspace`, `/clickup_list`), and task notifications in a forum topic (`/clickup_notify`, `/clickup_notify_off`). |

## Quick Start

### Prerequisites
- Node.js `24+` and `npm`
- Cloudflare account / Wrangler (only needed for remote `dev` or `deploy`)

### Setup & Verification

```sh
npm ci
cp .dev.vars.example .dev.vars   # Required for `npm run dev` (see docs/key-backup.md)
npm run typecheck
npm test
```

> Tests run locally in Miniflare via `@cloudflare/vitest-plugin` with mocked secrets and fake `AI`/`BROWSER` bindings.

### Local Development & Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | Start local Worker (`wrangler dev`). |
| `npm run typecheck` | Typecheck `src/` and `test/` (`tsc --noEmit`). |
| `npm test` | Run Vitest suite (`vitest run`). |
| `npm run cf-typegen` | Regenerate `worker-configuration.d.ts` from `wrangler.jsonc`. |
| `npm run deploy` | Deploy Worker (`wrangler deploy`). |

## ClickUp setup

ClickUp features go through a [clickup-mcp](docs/architecture.md#clickup) server, which may live in another Cloudflare account:

1. On the server, set `MCP_LOGIN_WORKSPACES` and `MCP_LOGIN_PROFILE=full`.
2. Set the GitHub Actions repository variables `CLICKUP_MCP_URL` (the server's public URL) and `BOT_PUBLIC_URL` (this Worker's public URL); the deploy passes them to the Worker. Both must be HTTPS; while either is blank only ClickUp features are disabled.
3. For notifications, add `<BOT_PUBLIC_URL>/clickup/webhook` to `MCP_WEBHOOK_ENDPOINTS` on the server.

### ClickUp notifications

A team admin who owns or administers the ClickUp Workspace runs `/clickup_notify` inside a forum topic, after choosing the default list with `/clickup_list`. The topic then gets one notice when a task of that list is created, gets an assignee, receives a comment, moves to a status containing "review" or "revisión", or reaches a done or closed status (one whose name contains "cancel" is not announced). Task names are read with that admin's connection, and comment notices carry an excerpt of up to 300 characters, so the group sees both even if a member cannot open the list in ClickUp. While the admin's connection cannot read the task, the notice goes out without name and excerpt. Comment text is not stored or logged; chat messages, comment edits and doc edits are not announced.

A new assignee, and whoever a comment mentions or is assigned to, is mentioned in Telegram if they are a team member who connected their account with `/clickup`; everyone else is only named. The first notice that needs it reads each connected member's ClickUp user id with their own connection and keeps it.

A webhook only receives the events it was created with. To start receiving comments on an existing setup, the admin who turned notifications on runs `/clickup_notify` again in the topic, which replaces the webhook. If another admin does it, ClickUp keeps the old webhook (the bot ignores its events) until its creator deletes it.

`/clickup_notify_off` turns the notices off. Changing the default list stops the notices until `/clickup_notify` is run again.

## HTTP Endpoints

- `GET /health` — Health check (`{ "status": "ok" }`).
- `POST /telegram/webhook` — Telegram Bot API webhook (`X-Telegram-Bot-Api-Secret-Token`).
- `POST /github/webhook` — GitHub webhook (`X-Hub-Signature-256`).
- `GET /clickup/callback` — Return page of the ClickUp login (shows the confirmation code).
- `POST /clickup/webhook` — ClickUp task events (`X-Signature`, one secret per webhook).

## Documentation

- [AGENTS.md](AGENTS.md) — Guidance for AI agents and repo invariants.
- [CONTRIBUTING.md](CONTRIBUTING.md) — Setup, TDD workflow, migrations, and PR checklist.
- [docs/architecture.md](docs/architecture.md) — Hexagonal architecture, bindings, security, and D1 migrations.
- [docs/key-backup.md](docs/key-backup.md) — `PII_KEYRING` generation, secret backup, and Cloudflare setup.

## License

[Apache-2.0](LICENSE)
