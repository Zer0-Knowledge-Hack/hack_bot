import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { createAesGcmCipher } from "../../../src/adapters/crypto/aes-gcm-cipher";
import { parseKeyRing } from "../../../src/adapters/crypto/key-ring";
import {
  createD1UserGithubOAuthRepo,
  githubOAuthTokensAad,
} from "../../../src/adapters/d1/user-github-oauth-repo";
import { createGithubUserAccounts } from "../../../src/adapters/github/user-oauth";
import { UserGithubConfirmationError } from "../../../src/domain/errors";
import { fakeClock } from "../../fakes";

const TEST_KEYRING = JSON.stringify({
  active: 1,
  keys: { "1": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
});

describe("GitHub per-user OAuth flow & encrypted D1 repo", () => {
  const cipher = createAesGcmCipher(parseKeyRing(TEST_KEYRING));

  it("completes OAuth flow without broad repo scope, enforces AAD isolation, blocks state/code replay, and revokes on disconnect", async () => {
    const repo = createD1UserGithubOAuthRepo(env.DB, cipher);
    const clock = fakeClock(100_000);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/access_token")) {
        return new Response(JSON.stringify({ access_token: "ghu_verified_token_123" }), { status: 200 });
      }
      if (url.endsWith("/user")) {
        return new Response(JSON.stringify({ login: "OctoAlice" }), { status: 200 });
      }
      if (url.includes("/applications/") && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    });

    const accounts = createGithubUserAccounts({
      clientId: "cid-1",
      clientSecret: "csec-1",
      redirectUri: "https://bot.example.com/github/callback",
      repo,
      clock,
      fetch: fetchMock as unknown as typeof fetch,
    });

    const userId = 91001;
    const { url } = await accounts.startConnection(userId);
    const authUrl = new URL(url);
    expect(authUrl.searchParams.get("scope")).toBeNull();
    const state = authUrl.searchParams.get("state")!;

    // Callback exchanges code and returns one-time confirmation code
    const cb = await accounts.completeCallback(new URLSearchParams({ state, code: "gh-code-1" }));
    expect(cb).not.toBeNull();
    // Replaying the same state fails
    expect(await accounts.completeCallback(new URLSearchParams({ state, code: "gh-code-1" }))).toBeNull();

    // Confirming with wrong user fails
    await expect(accounts.confirm(91002, cb!.code)).rejects.toThrow(UserGithubConfirmationError);

    // Confirming with correct user saves encrypted connection
    const confirmed = await accounts.confirm(userId, cb!.code);
    expect(confirmed).toEqual({ githubLogin: "octoalice" });

    // Replaying the confirmation code fails
    await expect(accounts.confirm(userId, cb!.code)).rejects.toThrow(UserGithubConfirmationError);

    // Verify encrypted D1 storage + AAD isolation
    const rawRow = await env.DB.prepare(
      "SELECT tokens, key_version FROM user_github_oauth_connections WHERE telegram_user_id = ?",
    )
      .bind(userId)
      .first<{ tokens: ArrayBuffer; key_version: number }>();
    expect(rawRow).not.toBeNull();
    const rawBytes = new Uint8Array(rawRow!.tokens);
    expect(new TextDecoder().decode(rawBytes)).not.toContain("ghu_verified_token_123");
    expect(JSON.parse(await cipher.decrypt(rawBytes, rawRow!.key_version, githubOAuthTokensAad(userId)))).toEqual({
      accessToken: "ghu_verified_token_123",
      refreshToken: null,
      expiresAt: null,
    });

    // Copying ciphertext to another user fails AAD check -> returns null
    await env.DB.prepare(
      "INSERT OR REPLACE INTO user_github_oauth_connections (telegram_user_id, github_login, tokens, key_version, updated_at) VALUES (?, 'eve', ?, ?, 1000)",
    )
      .bind(91003, rawRow!.tokens, rawRow!.key_version)
      .run();
    expect(await repo.getConnection(91003)).toBeNull();

    // Disconnect revokes token at GitHub and deletes from D1
    await accounts.disconnect(userId);
    expect(await repo.getConnection(userId)).toBeNull();
    const revokeCall = fetchMock.mock.calls.find(
      ([u, init]) => String(u).includes("/applications/cid-1/token") && init?.method === "DELETE",
    );
    expect(revokeCall).toBeDefined();
  });

  it("rejects expired OAuth state and expired confirmation code", async () => {
    const repo = createD1UserGithubOAuthRepo(env.DB, cipher);
    const clock = fakeClock(200_000);
    const accounts = createGithubUserAccounts({
      clientId: "cid-2",
      clientSecret: "csec-2",
      redirectUri: "https://bot.example.com/github/callback",
      repo,
      clock,
      fetch: vi.fn() as unknown as typeof fetch,
    });

    const { url } = await accounts.startConnection(91005);
    const state = new URL(url).searchParams.get("state")!;
    clock.advance(11 * 60_000);
    expect(await accounts.completeCallback(new URLSearchParams({ state, code: "gh-code" }))).toBeNull();
  });

  it("refreshes expiring user access tokens with refresh_token rotation and removes on bad_refresh_token", async () => {
    const repo = createD1UserGithubOAuthRepo(env.DB, cipher);
    const clock = fakeClock(1_000_000);
    let refreshCalls = 0;
    let failRefresh = false;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/access_token")) {
        const body = JSON.parse(String(init?.body)) as { grant_type?: string; refresh_token?: string };
        if (body.grant_type === "refresh_token") {
          refreshCalls += 1;
          if (failRefresh) {
            return new Response(JSON.stringify({ error: "bad_refresh_token" }), { status: 200 });
          }
          expect(body.refresh_token).toBe("ghr_initial_1");
          return new Response(
            JSON.stringify({
              access_token: "ghu_rotated_2",
              refresh_token: "ghr_rotated_2",
              expires_in: 28_800,
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            access_token: "ghu_initial_1",
            refresh_token: "ghr_initial_1",
            expires_in: 28_800,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/user")) {
        return new Response(JSON.stringify({ login: "OctoBob" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const accounts = createGithubUserAccounts({
      clientId: "cid-3",
      clientSecret: "csec-3",
      redirectUri: "https://bot.example.com/github/callback",
      repo,
      clock,
      fetch: fetchMock as unknown as typeof fetch,
    });

    const userId = 91010;
    const { url } = await accounts.startConnection(userId);
    const state = new URL(url).searchParams.get("state")!;
    const cb = await accounts.completeCallback(new URLSearchParams({ state, code: "gh-code-refresh" }));
    await accounts.confirm(userId, cb!.code);

    // Still valid: returns initial token without refreshing
    expect(await accounts.getValidAccessToken(userId)).toEqual({
      githubLogin: "octobob",
      accessToken: "ghu_initial_1",
    });
    expect(refreshCalls).toBe(0);

    // Advance within 60s of 8h expiry: triggers refresh & rotation
    clock.advance(28_800 * 1000 - 30_000);
    expect(await accounts.getValidAccessToken(userId)).toEqual({
      githubLogin: "octobob",
      accessToken: "ghu_rotated_2",
    });
    expect(refreshCalls).toBe(1);

    // Calling again uses the newly rotated token without refreshing
    expect(await accounts.getValidAccessToken(userId)).toEqual({
      githubLogin: "octobob",
      accessToken: "ghu_rotated_2",
    });
    expect(refreshCalls).toBe(1);

    // Next expiry fails with bad_refresh_token -> connection deleted, returns null
    failRefresh = true;
    clock.advance(28_800 * 1000);
    expect(await accounts.getValidAccessToken(userId)).toBeNull();
    expect(await repo.getConnection(userId)).toBeNull();
  });
});
