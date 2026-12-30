// Per-user GitHub OAuth flow & user-signed review submission client (Phase 3).
// Mirrors ClickUp OAuth confirmation: `/github connect` -> OAuth authorize ->
// `/github/callback` shows one-time confirmation code -> user confirms in DM ->
// token stored encrypted in D1 with AES-GCM + per-user AAD.

import {
  GithubUnavailableError,
  UserGithubConfirmationError,
} from "../../domain/errors";
import type { RepoFullName } from "../../domain/github";
import type {
  Clock,
  GithubUserReviewClient,
  UserGithubOAuthRepo,
} from "../../domain/ports";

const DEFAULT_OAUTH_BASE = "https://github.com/login/oauth";
const DEFAULT_API_BASE = "https://api.github.com";
const USER_AGENT = "hack-bot";
const API_VERSION = "2022-11-28";
const REQUEST_TIMEOUT_MS = 10_000;
const OAUTH_TTL_MS = 10 * 60_000;
const EXPIRY_MARGIN_MS = 60_000;
// Longer than the token request timeout so a live refresh is never overtaken.
const REFRESH_LEASE_MS = 30_000;
const REFRESH_WAIT_MS = 200;
const REFRESH_MAX_WAITS = 60;
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

interface ExchangedGithubToken {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
}

type RefreshGithubTokenResult =
  | { kind: "ok"; token: ExchangedGithubToken }
  | { kind: "invalid" }
  | { kind: "transient" };

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function randomBase64Url(bytes = 32): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...buf))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function confirmationCode(): string {
  const chars = Array.from(
    crypto.getRandomValues(new Uint8Array(10)),
    (b) => CODE_ALPHABET[b % 32],
  ).join("");
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
}

export interface GithubUserOAuthOptions {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  repo: UserGithubOAuthRepo;
  clock: Clock;
  fetch: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  oauthBaseUrl?: string;
  apiBaseUrl?: string;
}

export interface GithubUserAccounts {
  startConnection(telegramUserId: number): Promise<{ url: string }>;
  completeCallback(params: URLSearchParams): Promise<{ code: string } | null>;
  confirm(telegramUserId: number, code: string): Promise<{ githubLogin: string }>;
  disconnect(telegramUserId: number): Promise<void>;
  getConnectedLogin(telegramUserId: number): Promise<string | null>;
  getValidAccessToken(
    telegramUserId: number,
  ): Promise<{ githubLogin: string; accessToken: string } | null>;
}

export function createGithubUserAccounts(
  options: GithubUserOAuthOptions,
): GithubUserAccounts {
  const oauthBase = (options.oauthBaseUrl ?? DEFAULT_OAUTH_BASE).replace(/\/+$/, "");
  const apiBase = (options.apiBaseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  function parseTokenPayload(body: unknown, nowMs: number): ExchangedGithubToken | null {
    if (body === null || typeof body !== "object") return null;
    const raw = body as {
      access_token?: unknown;
      refresh_token?: unknown;
      expires_in?: unknown;
    };
    const accessToken =
      typeof raw.access_token === "string" && raw.access_token.trim()
        ? raw.access_token.trim()
        : null;
    if (!accessToken) return null;
    const refreshToken =
      typeof raw.refresh_token === "string" && raw.refresh_token.trim()
        ? raw.refresh_token.trim()
        : null;
    const expiresInSec =
      typeof raw.expires_in === "number" && Number.isFinite(raw.expires_in) && raw.expires_in > 0
        ? raw.expires_in
        : null;
    return {
      accessToken,
      refreshToken,
      expiresAt: expiresInSec !== null ? nowMs + expiresInSec * 1000 : null,
    };
  }

  async function exchangeCode(code: string): Promise<ExchangedGithubToken | null> {
    let response: Response;
    try {
      response = await options.fetch(`${oauthBase}/access_token`, {
        method: "POST",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": USER_AGENT,
        },
        body: JSON.stringify({
          client_id: options.clientId,
          client_secret: options.clientSecret,
          code,
          redirect_uri: options.redirectUri,
        }),
      });
    } catch {
      return null;
    }
    if (!response.ok) return null;
    try {
      return parseTokenPayload(await response.json(), options.clock.now());
    } catch {
      return null;
    }
  }

  async function refreshAccessToken(refreshToken: string): Promise<RefreshGithubTokenResult> {
    let response: Response;
    try {
      response = await options.fetch(`${oauthBase}/access_token`, {
        method: "POST",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": USER_AGENT,
        },
        body: JSON.stringify({
          client_id: options.clientId,
          client_secret: options.clientSecret,
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        }),
      });
    } catch {
      return { kind: "transient" };
    }
    if (response.status === 400 || response.status === 401) {
      return { kind: "invalid" };
    }
    if (!response.ok) {
      return { kind: "transient" };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { kind: "transient" };
    }
    if (body !== null && typeof body === "object" && "error" in body) {
      const errCode = (body as { error?: unknown }).error;
      if (errCode === "bad_refresh_token" || errCode === "incorrect_client_credentials") {
        return { kind: "invalid" };
      }
      return { kind: "transient" };
    }
    const parsed = parseTokenPayload(body, options.clock.now());
    return parsed ? { kind: "ok", token: parsed } : { kind: "transient" };
  }

  async function fetchAuthenticatedLogin(accessToken: string): Promise<string | null> {
    let response: Response;
    try {
      response = await options.fetch(`${apiBase}/user`, {
        method: "GET",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": API_VERSION,
          "User-Agent": USER_AGENT,
        },
      });
    } catch {
      return null;
    }
    if (!response.ok) return null;
    try {
      const body = (await response.json()) as { login?: unknown };
      return typeof body.login === "string" && body.login.trim()
        ? body.login.trim().toLowerCase()
        : null;
    } catch {
      return null;
    }
  }

  return {
    async startConnection(telegramUserId: number): Promise<{ url: string }> {
      const state = randomBase64Url(32);
      await options.repo.startState(
        telegramUserId,
        await sha256Hex(state),
        options.clock.now() + OAUTH_TTL_MS,
      );
      // Uses GitHub App user-to-server OAuth without broad `scope=repo`:
      // GitHub automatically scopes the resulting user token to the GitHub
      // App's fine-grained permissions (e.g. `pull_requests: write`).
      const url = new URL(`${oauthBase}/authorize`);
      url.searchParams.set("client_id", options.clientId);
      url.searchParams.set("redirect_uri", options.redirectUri);
      url.searchParams.set("state", state);
      return { url: url.toString() };
    },

    async completeCallback(params: URLSearchParams): Promise<{ code: string } | null> {
      const state = params.get("state");
      const oauthCode = params.get("code");
      if (!state || !oauthCode) return null;

      const now = options.clock.now();
      const telegramUserId = await options.repo.takeState(await sha256Hex(state), now);
      if (telegramUserId === null) return null;

      const exchanged = await exchangeCode(oauthCode);
      if (!exchanged) return null;

      // Always verify GitHub login from the OAuth token itself; never trust plaintext profiles.
      const githubLogin = await fetchAuthenticatedLogin(exchanged.accessToken);
      if (!githubLogin) return null;

      const code = confirmationCode();
      const kept = await options.repo.awaitCode(
        telegramUserId,
        await sha256Hex(code),
        githubLogin,
        exchanged.accessToken,
        now + OAUTH_TTL_MS,
        {
          refreshToken: exchanged.refreshToken,
          expiresAt: exchanged.expiresAt,
        },
      );
      return kept ? { code } : null;
    },

    async confirm(telegramUserId: number, code: string): Promise<{ githubLogin: string }> {
      const normalized = code.trim().toUpperCase();
      const pending = await options.repo.takeCode(
        telegramUserId,
        await sha256Hex(normalized),
        options.clock.now(),
      );
      if (!pending) {
        throw new UserGithubConfirmationError("GitHub confirmation code refused");
      }
      await options.repo.saveConnection(
        telegramUserId,
        pending.githubLogin,
        pending.accessToken,
        options.clock.now(),
        {
          refreshToken: pending.refreshToken ?? null,
          expiresAt: pending.expiresAt ?? null,
        },
      );
      return { githubLogin: pending.githubLogin };
    },

    async disconnect(telegramUserId: number): Promise<void> {
      const existing = await options.repo.getConnection(telegramUserId);
      if (existing) {
        // Best-effort token revocation at GitHub before deleting locally.
        const basic = btoa(`${options.clientId}:${options.clientSecret}`);
        await options
          .fetch(`${apiBase}/applications/${encodeURIComponent(options.clientId)}/token`, {
            method: "DELETE",
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            headers: {
              Authorization: `Basic ${basic}`,
              Accept: "application/vnd.github+json",
              "Content-Type": "application/json",
              "X-GitHub-Api-Version": API_VERSION,
              "User-Agent": USER_AGENT,
            },
            body: JSON.stringify({ access_token: existing.accessToken }),
          })
          .catch(() => {});
      }
      await options.repo.removeState(telegramUserId);
      await options.repo.deleteConnection(telegramUserId);
    },

    async getConnectedLogin(telegramUserId: number): Promise<string | null> {
      const conn = await options.repo.getConnection(telegramUserId);
      return conn ? conn.githubLogin : null;
    },

    async getValidAccessToken(
      telegramUserId: number,
    ): Promise<{ githubLogin: string; accessToken: string } | null> {
      for (let waits = 0; waits < REFRESH_MAX_WAITS; ) {
        const conn = await options.repo.getConnection(telegramUserId);
        if (!conn) return null;
        const now = options.clock.now();
        const expiresAt = conn.expiresAt ?? null;
        const needsRefresh = expiresAt !== null && expiresAt - EXPIRY_MARGIN_MS <= now;
        if (!needsRefresh) {
          return { githubLogin: conn.githubLogin, accessToken: conn.accessToken };
        }
        if (
          !conn.refreshToken ||
          !conn.version ||
          !options.repo.claimRefresh ||
          !options.repo.releaseRefresh ||
          !options.repo.rotateConnection
        ) {
          return null;
        }
        const claimed = await options.repo.claimRefresh(
          telegramUserId,
          conn.version,
          now,
          now + REFRESH_LEASE_MS,
        );
        if (!claimed) {
          waits += 1;
          await sleep(REFRESH_WAIT_MS);
          continue;
        }
        try {
          const refreshed = await refreshAccessToken(conn.refreshToken);
          if (refreshed.kind === "invalid") {
            if (options.repo.removeConnectionVersion) {
              await options.repo.removeConnectionVersion(telegramUserId, conn.version);
            } else {
              await options.repo.deleteConnection(telegramUserId);
            }
            return null;
          }
          if (refreshed.kind === "transient") {
            await options.repo.releaseRefresh(telegramUserId, conn.version);
            throw new GithubUnavailableError("GitHub token refresh failed", "network");
          }
          const rotated = await options.repo.rotateConnection(
            telegramUserId,
            conn.version,
            refreshed.token.accessToken,
            options.clock.now(),
            {
              refreshToken: refreshed.token.refreshToken ?? conn.refreshToken,
              expiresAt: refreshed.token.expiresAt,
            },
          );
          if (rotated) {
            return {
              githubLogin: conn.githubLogin,
              accessToken: refreshed.token.accessToken,
            };
          }
          // Disconnected or replaced concurrently; re-read.
        } catch (err) {
          await options.repo.releaseRefresh(telegramUserId, conn.version).catch(() => {});
          throw err;
        }
      }
      throw new GithubUnavailableError("GitHub token refresh still in progress", "network");
    },
  };
}

export interface GithubUserReviewClientOptions {
  fetch: typeof fetch;
  apiBaseUrl?: string;
}

export function createGithubUserReviewClient(
  options: GithubUserReviewClientOptions,
): GithubUserReviewClient {
  const apiBase = (options.apiBaseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, "");

  return {
    async getPullRequestHeadSha(
      accessToken: string,
      repo: RepoFullName,
      prNumber: number,
    ): Promise<string> {
      let response: Response;
      try {
        response = await options.fetch(`${apiBase}/repos/${repo}/pulls/${prNumber}`, {
          method: "GET",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": API_VERSION,
            "User-Agent": USER_AGENT,
          },
        });
      } catch {
        throw new GithubUnavailableError("GitHub head_sha lookup failed", "network");
      }

      if (response.status === 401 || response.status === 403) {
        throw new GithubUnavailableError("GitHub user token rejected", "auth-failed");
      }
      if (response.status === 429) {
        throw new GithubUnavailableError("GitHub API rate limited", "rate-limited");
      }
      if (!response.ok) {
        throw new GithubUnavailableError("GitHub API error", "http-error");
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new GithubUnavailableError("Invalid GitHub PR JSON", "bad-response");
      }

      const sha =
        body !== null && typeof body === "object"
          ? ((body as { head?: { sha?: unknown } }).head?.sha ?? null)
          : null;
      if (typeof sha !== "string" || !sha) {
        throw new GithubUnavailableError("Missing head.sha in PR response", "bad-response");
      }
      return sha;
    },

    async submitReview(
      accessToken: string,
      input: {
        repo: RepoFullName;
        prNumber: number;
        commitId: string;
        event: "APPROVE" | "REQUEST_CHANGES";
        body: string;
      },
    ): Promise<void> {
      let response: Response;
      try {
        response = await options.fetch(
          `${apiBase}/repos/${input.repo}/pulls/${input.prNumber}/reviews`,
          {
            method: "POST",
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            headers: {
              Authorization: `Bearer ${accessToken}`,
              Accept: "application/vnd.github+json",
              "Content-Type": "application/json",
              "X-GitHub-Api-Version": API_VERSION,
              "User-Agent": USER_AGENT,
            },
            body: JSON.stringify({
              commit_id: input.commitId,
              event: input.event,
              body: input.body,
            }),
          },
        );
      } catch {
        throw new GithubUnavailableError("GitHub review submit failed", "network");
      }

      if (response.status === 401 || response.status === 403) {
        throw new GithubUnavailableError("GitHub user token rejected", "auth-failed");
      }
      if (response.status === 429) {
        throw new GithubUnavailableError("GitHub API rate limited", "rate-limited");
      }
      if (!response.ok) {
        throw new GithubUnavailableError("GitHub review submit HTTP error", "http-error");
      }
    },
  };
}
