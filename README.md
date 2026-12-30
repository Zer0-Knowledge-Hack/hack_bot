# hack_bot

Multi-team Telegram "team secretary" bot running on **Cloudflare Workers**, **Hono**, **grammY**, **D1**, **Queues**, **Workers AI**, and **Browser Rendering**.

## Capabilities

| Area | Features |
|------|----------|
| **Teams & Profiles** | Multi-team registration (`/setup`, `/join`), role management (`/promote`, `/demote`), data channel binding (`/datachannel`), and AES-GCM-256 encrypted member profiles (`/profile`). |
| **GitHub Alerts & Review DMs** | Org/repo linking to Telegram forum topics (`/linkrepo`, `/unlinkrepo`, `/repos`), HMAC-verified `/github/webhook` delivery (subscribe to **Pull requests**, **Pull request reviews**, and **Issues**), immediate per-member DM notifications for PR review requests (via `github_username`), and hourly 24h stale-review DM reminders, checked against GitHub when the GitHub App is configured and ending 14 days after the request. |
| **Hackathon Analysis** | Async URL analysis (`/hackathon`, `/hackathons`, `/unlinkhackathon`) via Cloudflare Queues, static/Puppeteer page fetching, and Workers AI extraction. |
| **Natural Language & Feedback Inbox** | Natural language intent routing, voice-note transcription via Workers AI Whisper STT, and D1-backed feedback capture, listing, synthesis, and archiving. |
| **ClickUp** | Per-user account connection in private chat (`/clickup`, `/clickup_disconnect`), own open tasks (`/mytasks` or natural language, delivered in private), task creation with confirmation (`/task` or natural language), admin setup (`/clickup_workspace`, `/clickup_list`), and task notifications in a forum topic (`/clickup_notify`, `/clickup_notify_off`). |
| **Personal Pending & Daily Digest** | Merged ClickUp tasks + GitHub assigned issues & PR review requests (`/pending` or natural language, delivered privately) and scheduled daily DM digest (`/digest [on|off]`, admin `/digest schedule <HH:00|off>`) via hourly UTC cron (`0 * * * *`). |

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

A team admin runs `/clickup_notify` inside a forum topic and picks, with buttons in a menu only that admin sees (a Telegram ephemeral message), what the topic announces: whole folders (including lists created later, with single lists left out), single lists, and event types (created, assigned, commented, review, completed). Nothing is selected at first, and nothing changes until **Listo**, which tells the topic who changed the notices, without saying what is followed. **Listo** turns the notices on; this needs a ClickUp Workspace owner or admin, because it creates one Workspace webhook. Later changes need no new webhook. The ClickUp MCP server must support Workspace webhooks.

A notice has one item per line: task, folder and list, who did it, who it is for, and the link. It never carries comment text. Events outside the selection are dropped without being stored. Names are read with the connection of the admin who turned the notices on, so the group sees them even if a member cannot open the list in ClickUp; while that connection cannot read a task, its event is dropped, except that on a passing ClickUp failure (rate limit, server error, no answer) the bot asks ClickUp to deliver it again. A status containing "review" or "revisión" counts as review; a done or closed status counts as completed, unless its name contains "cancel". Chat messages, comment edits and doc edits are not announced.

A setup made before the menu keeps announcing its one list until the admin opens the menu and presses **Listo**.

`/clickup_notify_off` turns the notices off and keeps the selection. Pressing **Listo** again checks the webhook with that admin's connection: a suspended one is reactivated, and a missing one (or one another admin created) is replaced. Folders and lists are cached for a minute, so a list moved between folders may take that long to be noticed; each announced event still reads its task, which counts against ClickUp's per-minute limit.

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
- [docs/github-app-setup.md](docs/github-app-setup.md) — Read-only GitHub App setup and Wrangler secrets for `/pending` and daily DM digests.
- [docs/key-backup.md](docs/key-backup.md) — `PII_KEYRING` generation, secret backup, and Cloudflare setup.

## License

[Apache-2.0](LICENSE)
