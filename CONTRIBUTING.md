# Contributing to hack_bot

Thanks for contributing to `hack_bot`. This guide covers local setup, development conventions, and the pull request process.

## Quick Start

1. **Prerequisites**: Node.js `24+` (matching CI in `.github/workflows/ci.yml`) and `npm`.
2. **Install dependencies**:
   ```sh
   npm ci
   ```
3. **Configure local secrets** (for `npm run dev` only — tests use mock bindings from `vitest.config.ts`):
   ```sh
   cp .dev.vars.example .dev.vars
   ```
   Fill in `.dev.vars` following [docs/key-backup.md](docs/key-backup.md). Never commit `.dev.vars`.
4. **Verify your environment**:
   ```sh
   npm run typecheck
   npm test
   ```

## Development Workflow

### 1. Respect Architectural Boundaries
- Keep business rules in `src/domain/` free of Hono, grammY, D1, or Cloudflare Worker imports.
- Put infrastructure code in `src/adapters/` behind port interfaces defined in `src/domain/ports.ts`.
- Wire new dependencies in `src/composition.ts`.

### 2. Write Tests First (TDD)
- Add or update unit/integration tests under `test/` mirroring the `src/` layout.
- Tests run inside Miniflare via `@cloudflare/vitest-pool-workers` with D1 migrations applied automatically (`test/setup/apply-migrations.ts`).
- Do not call live external APIs or remote Workers AI/Browser bindings in tests; use fakes in `test/fakes/`.

### 3. Database Migrations (`migrations/`)
- Add new SQL files sequentially (`0007_<name>.sql`, etc.).
- **Backward compatibility is mandatory**: CI runs `npx wrangler d1 migrations apply hack-bot-db --remote` **before** `npx wrangler deploy`. Existing Worker code must continue working while the migration applies.

### 4. Wrangler Config Changes
If you modify bindings or vars in `wrangler.jsonc`, regenerate types and commit the updated file:
```sh
npm run cf-typegen
```

## Pull Request Checklist

- [ ] Branch created from up-to-date `main`.
- [ ] Commits follow [Conventional Commits](https://www.conventionalcommits.org/) (e.g., `feat(feedback): ...`, `fix(nl): ...`, `docs: ...`).
- [ ] `npm run typecheck` passes with zero errors.
- [ ] `npm test` passes completely.
- [ ] No secrets, tokens, or PII added to code, tests, or logs.
- [ ] New `wrangler.jsonc` bindings reflected in `src/env.ts` and `worker-configuration.d.ts` (if applicable).
