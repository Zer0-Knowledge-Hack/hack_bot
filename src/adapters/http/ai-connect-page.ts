// Minimal HTTPS onboarding form and one-time token service for `/ai/connect`.
// Cloudflare Account ID and Workers AI API Token are submitted directly over
// HTTPS to this Worker and NEVER traverse Telegram servers or chat history.
// The one-time token is delivered in the URL fragment (`#token`) so it never
// appears in HTTP request URLs or Worker observability logs.

import type {
  Clock,
  UserAiConnectTokenRepo,
  UserAiConnectionRepo,
} from "../../domain/ports";
import { aiConnectPageCopy } from "../telegram/copy";

const CONNECT_TOKEN_TTL_MS = 10 * 60_000;
const ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/i;

const SECURITY_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function randomToken(): string {
  const buf = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...buf))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export interface UserAiOnboardingDeps {
  tokenRepo: UserAiConnectTokenRepo;
  connectionRepo: UserAiConnectionRepo;
  publicOrigin: string;
  clock: Clock;
}

export interface UserAiOnboarding {
  createConnectLink(telegramUserId: number): Promise<{ url: string; expiresAt: number }>;
  validateToken(token: string): Promise<boolean>;
  submitCredentials(input: {
    token: string;
    accountId: string;
    apiToken: string;
  }): Promise<
    | { kind: "ok" }
    | { kind: "invalid-token" }
    | { kind: "invalid-input"; reason: string }
  >;
  disconnect(telegramUserId: number): Promise<void>;
}

export function createUserAiOnboarding(deps: UserAiOnboardingDeps): UserAiOnboarding {
  return {
    async createConnectLink(telegramUserId: number) {
      const token = randomToken();
      const now = deps.clock.now();
      const expiresAt = now + CONNECT_TOKEN_TTL_MS;
      await deps.tokenRepo.create(telegramUserId, await sha256Hex(token), expiresAt, now);
      // Put the one-time token in the URL fragment (`#...`) so browsers never
      // send it in GET query strings or Cloudflare Workers observability logs.
      return {
        url: `${deps.publicOrigin}/ai/connect#${encodeURIComponent(token)}`,
        expiresAt,
      };
    },

    async validateToken(token: string): Promise<boolean> {
      const trimmed = token.trim();
      if (!trimmed) return false;
      return deps.tokenRepo.isValid(await sha256Hex(trimmed), deps.clock.now());
    },

    async submitCredentials(input) {
      const token = input.token.trim();
      const accountId = input.accountId.trim();
      const apiToken = input.apiToken.trim();

      if (!token) return { kind: "invalid-token" };
      if (!ACCOUNT_ID_PATTERN.test(accountId)) {
        return { kind: "invalid-input", reason: "invalid-account-id" };
      }
      if (apiToken.length < 10 || apiToken.length > 512) {
        return { kind: "invalid-input", reason: "invalid-api-token" };
      }

      const now = deps.clock.now();
      const telegramUserId = await deps.tokenRepo.consume(await sha256Hex(token), now);
      if (telegramUserId === null) {
        return { kind: "invalid-token" };
      }

      await deps.connectionRepo.saveCredentials(
        telegramUserId,
        { accountId, apiToken },
        now,
      );
      return { kind: "ok" };
    },

    async disconnect(telegramUserId: number): Promise<void> {
      await deps.tokenRepo.deleteForUser(telegramUserId);
      await deps.connectionRepo.deleteCredentials(telegramUserId);
    },
  };
}

export function aiConnectFormPage(): Response {
  const html = `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtmlAttr(aiConnectPageCopy.formTitle)}</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 480px; margin: 2rem auto; padding: 0 1rem; color: #111; }
  label { display: block; margin-top: 1rem; font-weight: 600; }
  input { width: 100%; padding: 0.6rem; margin-top: 0.35rem; box-sizing: border-box; font-family: monospace; }
  button { margin-top: 1.25rem; padding: 0.7rem 1.25rem; font-size: 1rem; cursor: pointer; }
  .hint { color: #555; font-size: 0.9rem; }
  .warn { background: #fff8e1; border: 1px solid #f0c36d; padding: 0.75rem; border-radius: 6px; font-size: 0.9rem; }
</style>
</head>
<body>
  <h1>${escapeHtmlAttr(aiConnectPageCopy.formHeading)}</h1>
  <p class="warn">${escapeHtmlAttr(aiConnectPageCopy.formWarningPrefix)}<strong>${escapeHtmlAttr(aiConnectPageCopy.formWarningCommand)}</strong>${escapeHtmlAttr(aiConnectPageCopy.formWarningSuffix)}</p>
  <p class="hint">${escapeHtmlAttr(aiConnectPageCopy.formHintPrefix)}<strong>${escapeHtmlAttr(aiConnectPageCopy.formHintScope)}</strong>${escapeHtmlAttr(aiConnectPageCopy.formHintSuffix)}</p>
  <form method="POST" action="/ai/connect" autocomplete="off">
    <input id="token" type="hidden" name="token" value="">
    <label for="account_id">${escapeHtmlAttr(aiConnectPageCopy.accountIdLabel)}</label>
    <input id="account_id" name="account_id" type="text" required minlength="32" maxlength="32" autocomplete="off" spellcheck="false">
    <label for="api_token">${escapeHtmlAttr(aiConnectPageCopy.apiTokenLabel)}</label>
    <input id="api_token" name="api_token" type="password" required minlength="10" autocomplete="new-password">
    <button type="submit">${escapeHtmlAttr(aiConnectPageCopy.submitButton)}</button>
  </form>
  <script>
    (function () {
      var hash = window.location.hash ? window.location.hash.slice(1) : "";
      if (hash) {
        document.getElementById("token").value = decodeURIComponent(hash);
      }
    })();
  </script>
</body>
</html>`;
  return new Response(html, { status: 200, headers: SECURITY_HEADERS });
}

export function aiConnectResultPage(
  status: number,
  title: string,
  message: string,
): Response {
  const html = `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtmlAttr(title)}</title>
</head>
<body>
  <h1>${escapeHtmlAttr(title)}</h1>
  <p>${escapeHtmlAttr(message)}</p>
</body>
</html>`;
  return new Response(html, { status, headers: SECURITY_HEADERS });
}
