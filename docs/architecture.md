# Architecture Overview

`hack_bot` is a serverless Telegram bot built on **Cloudflare Workers** using a **Hexagonal Architecture (Ports & Adapters)**.

## High-Level Structure

```text
HTTP / Queue Events (src/index.ts)
        │
        ▼
Composition Root (src/composition.ts)
        │  wires Env bindings + concrete adapters
        ▼
Domain Use Cases & Ports (src/domain/)
        ▲
        │  implements ports
Adapters (src/adapters/)
  ├── clickup/   ClickUp MCP server: OAuth client, per-user tokens, TaskTracker
  ├── d1/        D1 repositories, quotas, audit log
  ├── telegram/  grammY bot, commands, NL & voice handlers, forum topics
  ├── github/    HMAC signature verification, event mapper, repo metadata, GitHub App auth & read-only REST client
  ├── llm/       Workers AI intent classifier, extractor, Whisper STT, feedback synthesizer
  ├── browser/   Cloudflare Browser Rendering (@cloudflare/puppeteer)
  ├── http/      Safe URL fetcher & HTML-to-text extraction
  ├── crypto/    AES-GCM-256 PII keyring & constant-time comparison
  ├── queue/     Hackathon analysis job producer/message parser
  └── log/       Allowlist-only structured logger
```

## Entrypoints (`src/index.ts`)

| Entrypoint | Trigger | Purpose |
|------------|---------|---------|
| `GET /health` | HTTP | Health check (`{ status: "ok" }`). |
| `POST /telegram/webhook` | Telegram Bot API | Verifies `X-Telegram-Bot-Api-Secret-Token` in constant time, builds the bot via `buildBot(env)`, and dispatches updates to grammY. |
| `POST /github/webhook` | GitHub Org/Repo Webhook | Verifies `X-Hub-Signature-256` HMAC, maps allowlisted `pull_request`, `pull_request_review`, and `issues` events, tracks per-member PR review requests (with immediate reviewer DMs), and routes topic alerts to linked Telegram forum topics. |
| `GET /clickup/callback` | Browser | Spends the link's single-use `state`, exchanges the authorization code and shows a confirmation code. |
| `POST /clickup/webhook` | ClickUp Webhook | Picks the webhook by `webhook_id`, verifies `X-Signature` (HMAC-SHA256 of the raw body) with its secret, and posts task notices to the configured topic. |
| `GET/POST /ai/connect` | Browser | One-time HTTPS onboarding form for per-user Cloudflare Workers AI credentials (Account ID + API token travel in POST body only, token in URL fragment, stored AES-GCM+AAD encrypted in D1). |
| `GET /github/callback` | Browser | Completes per-user GitHub OAuth flow and shows a one-time confirmation code for `/github confirm`. |
| `queue()` | `hackathon-analysis` & `pr-triage` Queues | Consumes queued hackathon URL analysis jobs (`max_batch_size: 1`, `max_concurrency: 1`, `max_retries: 5`) and on-demand PR triage jobs (`pr-triage`, per-user Workers AI only, never `env.AI`). |
| `scheduled()` | Hourly UTC Cron (`0 * * * *`) | Runs `runDailyDigest` (for teams whose configured `hour_utc` matches the current UTC hour, enforcing per-user opt-out and once-per-UTC-day delivery idempotency) and 24h stale PR review reminders (`remindStaleReviews`) independently. |

## Cloudflare Bindings (`wrangler.jsonc` & `src/env.ts`)

| Binding | Type | Role |
|---------|------|------|
| `DB` | D1 Database (`hack-bot-db`) | Stores teams, memberships, encrypted profiles, repo/hackathon topic links, analysis jobs, NL confirmations, feedback notes, and PR triage credentials/memory/verdicts. |
| `AI` | Workers AI | Runs LLM intent classification, hackathon extraction, feedback synthesis, and Whisper speech-to-text for voice notes (never used for per-user PR triage). |
| `BROWSER` | Browser Rendering | Renders JS-heavy hackathon pages when static fetch is insufficient. |
| `HACKATHON_QUEUE` | Queue | Decouples `/hackathon <url>` requests from long-running fetch/LLM extraction jobs. |
| `PR_TRIAGE_QUEUE` | Queue | Dedicated `pr-triage` queue for on-demand PR triage triggered from DM review notifications (create once with `npx wrangler queues create pr-triage`). |

Additional Worker secrets for Phase 3 user-signed GitHub reviews: `GITHUB_OAUTH_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET` (GitHub App user-to-server OAuth, no broad `repo` scope).

## Security & PII Model

- **Webhook authentication**: Both Telegram and GitHub webhooks use `timingSafeCompare` (`src/adapters/crypto/timing-safe-compare.ts`) before parsing payloads.
- **PII encryption**: Sensitive member profile fields are encrypted at rest with AES-GCM-256 using `PII_KEYRING` (`src/adapters/crypto/key-ring.ts`, `aes-gcm-cipher.ts`). See [docs/key-backup.md](key-backup.md).
- **Safe logging**: `src/adapters/log/safe-logger.ts` emits structured logs with allowlisted fields only—no user text, secrets, or raw payloads.

## Database Migrations

SQL migrations live in `migrations/` and are applied sequentially:

1. `0001_init.sql` — Core teams, members, memberships, encrypted profiles, and audit log.
2. `0002_github_alerts.sql` — GitHub org claims and repo-to-topic links.
3. `0003_hackathon_analysis.sql` — Hackathon analyses, async job state, and daily quotas.
4. `0004_hackathon_participation.sql` — Participation tracking and topic links.
5. `0005_natural_language_text.sql` — NL classification quotas and pending confirmation state.
6. `0006_feedback_inbox.sql` — `feedback_notes` table for mobile/voice feedback capture and synthesis.
7. `0007_clickup_oauth.sql` — `clickup_connections`, one encrypted ClickUp login per Telegram user.
8. `0008_clickup_connect.sql` — `clickup_clients` (the bot's registration) and `clickup_pending` (connections awaiting their code).
9. `0009_clickup_team_settings.sql` — `clickup_team_settings`, the team's ClickUp Workspace and default list.
10. `0010_clickup_webhooks.sql` — `clickup_webhooks` (one per team: encrypted secret, list, topic, admin) and `clickup_webhook_events` (changes already announced).
11. `0011_clickup_user_ids.sql` — `clickup_connections.clickup_user_id`, the ClickUp user behind a login.
12. `0012_clickup_lookup_failures.sql` — `clickup_connections.clickup_lookup_failed_at`, when reading that id last failed.
13. `0013_clickup_follows.sql` — `clickup_follows`, per-team ClickUp folder/list/event notification selection.
14. `0014_digest_settings.sql` — `team_digest_settings`, `user_digest_preferences`, and `digest_deliveries` for daily DM digests.
15. `0015_github_review_notifications.sql` — `github_review_notifications`, tracking pending PR review requests, `head_sha`, draft state, and 24h stale-reminder cooldowns.
16. `0016_user_ai_and_memory.sql` — encrypted per-user Workers AI credentials (`user_ai_connections`), one-time onboarding tokens (`user_ai_connect_tokens`), explicit user memory/skills (`user_triage_memory`), team baseline (`team_triage_baseline`), per-repo sensitive paths (`repo_triage_rules`), encrypted per-user GitHub OAuth (`user_github_oauth_connections`, `user_github_oauth_states`), and SHA-bound PR triage verdicts (`pr_triage_verdicts`).

## ClickUp

The domain sees only the `TaskTracker` port. The bot is a public OAuth client of the [clickup-mcp](https://github.com/Zer0-Knowledge-Hack/clickup-mcp) server, like any other agent, over public HTTPS (`CLICKUP_MCP_URL`, `BOT_PUBLIC_URL`; no new secret).

- `src/adapters/clickup/oauth.ts` — dynamic client registration, PKCE S256, code and refresh grants.
- `src/adapters/clickup/access-tokens.ts` — tokens encrypted with `PII_KEYRING`. Refresh tokens rotate and reuse revokes the login, so a lease in D1 lets only one request refresh.
- `src/adapters/clickup/mcp-task-tracker.ts` — `@modelcontextprotocol/client` with the caller's own access token and a fixed list of tools. A write without a definite answer is never retried.
- `src/adapters/clickup/accounts.ts` — connect and disconnect behind the `TrackerAccounts` port. `/clickup` (private chat) sends the authorization link; the callback keeps the tokens pending and shows a code that the same Telegram user must send back, so a forwarded link cannot connect someone else's account. Link and code are single use, last 10 minutes and are stored hashed.
- `src/domain/usecases/list-my-tasks.ts` — the caller's open tasks in the team's Workspace (chosen once by an admin when the account sees several), delivered to the caller's private chat.
- `src/domain/usecases/propose-task.ts` — `/task` and the `create_task` intent propose a title and the team's default list (set by an admin with `/clickup_list`). The task is created only after the requester confirms, through the natural-language confirmation store, whose single consume makes the write run at most once. The classifier can never set the list.
- Notifications: the `/clickup_notify` menu (`src/adapters/telegram/clickup-notify.ts`) stores what a team follows in `clickup_follows` and creates one Workspace webhook through the `TrackerWebhooks` port. `src/adapters/clickup/webhook.ts` verifies and maps the events, never reading comment text, and `src/domain/usecases/announce-tracker-event.ts` drops what is not followed (reading the task, and the folders of the followed spaces, with the admin's connection), dedupes by `(webhook_id, history_item_id)` (claiming a change deletes the ones of that webhook older than 30 days, and removing the webhook deletes them all) and posts plain text, synchronously as GitHub alerts do. Mentions are explicit message entities, never markup. Folder and list reads are cached for a minute per isolate and person (`src/domain/tracker-cache.ts`). A webhook row with a `list_id` is an older single-list setup.
