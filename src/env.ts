import type { AnalysisJobMessage, PrTriageJobMessage } from "./domain/entities";

// Worker bindings/secrets (wrangler.jsonc `d1_databases`, `ai`, `browser`,
// `queues.producers` and `vars`, and secrets set via `wrangler secret put` /
// `.dev.vars` locally — see .dev.vars.example).
export interface Env {
  DB: D1Database;
  BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  PII_KEYRING: string;
  BOT_INFO: string;
  // GitHub webhook HMAC secret (design.md "Secret scope" — one global
  // secret). Missing/empty is a config error, never a default (see
  // src/adapters/github/signature.ts).
  GITHUB_WEBHOOK_SECRET: string;
  // Hackathon analysis (design.md "File Changes"). `AI` is typed as the
  // structural subset the extractor adapter calls, so tests inject plain
  // fakes; the generated `Ai` binding satisfies it.
  AI: {
    run(
      model: string,
      inputs: Record<string, unknown>,
      options?: { signal?: AbortSignal },
    ): Promise<unknown>;
  };
  // Browser Rendering binding, handed opaquely to `puppeteer.launch`.
  BROWSER: BrowserRun;
  // Producer side of the `hackathon-analysis` queue (`/hackathon <url>`).
  HACKATHON_QUEUE: Queue<AnalysisJobMessage>;
  // Producer side of the dedicated `pr-triage` queue (on-demand PR triage).
  PR_TRIAGE_QUEUE?: Queue<PrTriageJobMessage>;
  // Workers AI catalog IDs for the primary and fallback extraction models
  // (validated by the extractor; empty means "not configured").
  HACKATHON_MODEL_PRIMARY: string;
  HACKATHON_MODEL_FALLBACK: string;
  // Workers AI catalog ID for NL intent classification (natural-language-text).
  // Blank/unset ⇒ NL path replies "not configured"; slash commands unaffected.
  NL_MODEL_PRIMARY: string;
  // Public URLs of the ClickUp MCP server and of this bot (its OAuth callback
  // lives there). Either one blank or not HTTPS disables the ClickUp features
  // only; everything else keeps working.
  CLICKUP_MCP_URL?: string;
  BOT_PUBLIC_URL?: string;
  // Org GitHub App credentials (read-only: issues, pull_requests).
  // Blank/unset disables GitHub pending queries gracefully; everything else
  // keeps working.
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_APP_INSTALLATION_ID?: string;
  // Per-user GitHub OAuth app credentials for user-signed PR review submission.
  // Blank/unset disables user-signed review submission gracefully.
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
}
