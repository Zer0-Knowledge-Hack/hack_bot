# AGENTS.md

Guidance for AI coding agents and contributors working in `hack_bot`.

## Project Overview

`hack_bot` is a multi-team Telegram "team secretary" bot running on **Cloudflare Workers**. It is built with TypeScript, **Hono** (HTTP routes), **grammY** (Telegram bot), **D1** (SQLite), **Cloudflare Queues**, **Workers AI**, and **Browser Rendering** (`@cloudflare/puppeteer`).

## Architecture & Boundaries

The codebase follows a **Hexagonal Architecture (Ports & Adapters)**:

| Layer | Path | Rules |
|-------|------|-------|
| **Domain** | `src/domain/` | Pure business logic, entities, use cases, NL lexicon/intents, copy catalogs, and port interfaces (`ports.ts`). **Must not** import Cloudflare, Hono, grammY, or D1 adapters. |
| **Adapters** | `src/adapters/` | Concrete implementations for D1 (`d1/`), Telegram (`telegram/`), GitHub (`github/`), Workers AI (`llm/`), Browser (`browser/`), HTTP (`http/`), Crypto (`crypto/`), Queue (`queue/`), and Logging (`log/`). |
| **Composition Root** | `src/composition.ts` | Wires environment bindings (`src/env.ts`) and adapters into bot handlers, GitHub router, and queue consumers. |
| **Entrypoints** | `src/index.ts` | Hono HTTP routes (`/health`, `/telegram/webhook`, `/github/webhook`) and Cloudflare Queue consumer (`queue()`). |

See [docs/architecture.md](docs/architecture.md) for full details.

## Non-Negotiable Invariants

1. **No hardcoded team/org config**: Team IDs, chat IDs, org slugs, and member lists live in D1 or environment bindings, never in source code.
2. **Fail closed on secrets**: Missing or malformed `WEBHOOK_SECRET`, `GITHUB_WEBHOOK_SECRET`, or `PII_KEYRING` must fail closed (`401` or `500`), never fall back to defaults or plaintext.
3. **Allowlist-only logging**: Use `src/adapters/log/safe-logger.ts`. Never log PII, raw webhook payloads, tokens, or `ConfigError` secrets.
4. **Backward-compatible D1 migrations**: CI applies `migrations/*.sql` to remote D1 **before** deploying the new Worker (`.github/workflows/ci.yml`). Migrations must not break the previously deployed Worker.
5. **Artifact language**: Code, identifiers, comments, tests, and documentation are in **English**. User-facing Telegram bot copy lives in `src/domain/copy.ts` and `src/adapters/telegram/copy.ts` (currently Spanish).

## Commands

Run from the repository root (`D:\Proyectos\Javascript\packages\hack_bot` or `./`):

| Command | Purpose |
|---------|---------|
| `npm run typecheck` | Run `tsc --noEmit` across `src/` and `test/`. |
| `npm test` | Run the full Vitest suite (`vitest run`) in Miniflare. |
| `npm run test:watch` | Run Vitest in watch mode. |
| `npm run dev` | Start local Wrangler dev server (`wrangler dev`). |
| `npm run cf-typegen` | Regenerate `worker-configuration.d.ts` after changing `wrangler.jsonc`. |
| `npm run harness` | Run the remote hackathon evaluation harness (`scripts/hackathon-harness/`). |

## Testing Conventions

- **Runtime**: Tests run via `@cloudflare/vitest-pool-workers` (`vitest.config.ts`) with `remoteBindings: false`.
- **D1 setup**: `test/setup/apply-migrations.ts` applies all `migrations/*.sql` automatically before tests.
- **Fakes**: `AI` and `BROWSER` bindings are remote-only; tests inject fakes (`test/fakes/`) instead of calling live Cloudflare APIs.
- **TDD**: Follow RED-GREEN-REFACTOR when adding or modifying behavior. Run `npm run typecheck` and `npm test` before finishing any change.

## Specs & Git Workflow

- **OpenSpec**: Canonical behavior specifications live in `openspec/specs/`, and completed change records live in `openspec/changes/archive/`. Configuration is in `openspec/config.yaml`.
- **Commits**: Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `chore:`, `test:`, `refactor:`).
- **Deploy**: Pushing or merging to `main` triggers `.github/workflows/ci.yml` (`verify` → `deploy`). Never push directly to `main` without passing `typecheck` and `test`.
