import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createClickUpAccessTokens } from "../../../src/adapters/clickup/access-tokens";
import { createClickUpOAuth } from "../../../src/adapters/clickup/oauth";
import { createAesGcmCipher } from "../../../src/adapters/crypto/aes-gcm-cipher";
import { parseKeyRing } from "../../../src/adapters/crypto/key-ring";
import { createD1ClickUpConnectionRepo } from "../../../src/adapters/d1/clickup-connection-repo";
import { TrackerNotConnectedError, TrackerUnavailableError } from "../../../src/domain/errors";
import { fakeClickUpOAuth } from "../../fakes/clickup-oauth";

const cipher = createAesGcmCipher(
  parseKeyRing(JSON.stringify({ active: 1, keys: { "1": btoa("k".repeat(32)) } })),
);

function make(options?: Parameters<typeof fakeClickUpOAuth>[0]) {
  const server = fakeClickUpOAuth(options);
  server.addRefreshToken("old-refresh");
  const time = { now: 1_000_000 };
  const build = () =>
    createClickUpAccessTokens({
      repo: createD1ClickUpConnectionRepo(env.DB),
      cipher,
      oauth: createClickUpOAuth({
        serverUrl: "https://mcp.example",
        redirectUri: "https://bot.example/clickup/callback",
        fetch: (request) => server.fetch(request),
      }),
      clock: { now: () => time.now },
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
  return { server, time, tokens: build(), build };
}

const stored = { access: "old-access", refresh: "old-refresh", expiresInMs: 3_600_000 };

describe("ClickUp access tokens", () => {
  it("returns each user's own token and never stores it in plaintext", async () => {
    const { tokens, server } = make();
    await tokens.save(1, "client-1", stored);
    await tokens.save(2, "client-1", { ...stored, access: "other-access" });

    await expect(tokens.get(1)).resolves.toBe("old-access");
    await expect(tokens.get(2)).resolves.toBe("other-access");
    expect(server.requests).toEqual([]);

    const row = await env.DB.prepare("SELECT * FROM clickup_connections WHERE telegram_user_id = 1").first();
    const bytes = new TextDecoder().decode(new Uint8Array((row as { tokens: ArrayBuffer }).tokens));
    expect(bytes).not.toContain("old-access");
    expect(bytes).not.toContain("old-refresh");
  });

  it("asks to connect when there is no connection", async () => {
    await expect(make().tokens.get(404)).rejects.toBeInstanceOf(TrackerNotConnectedError);
  });

  it("asks to connect again when the stored row cannot be decrypted", async () => {
    const { tokens } = make();
    await tokens.save(3, "client-1", stored);
    await env.DB.prepare("UPDATE clickup_connections SET telegram_user_id = 4 WHERE telegram_user_id = 3").run();

    await expect(tokens.get(4)).rejects.toBeInstanceOf(TrackerNotConnectedError);
  });

  it("refreshes an expired token once and keeps the rotated one", async () => {
    const { tokens, server, time } = make();
    await tokens.save(5, "client-1", stored);
    time.now += 3_600_000;

    await expect(tokens.get(5)).resolves.toBe("access-1");
    await expect(tokens.get(5)).resolves.toBe("access-1");
    time.now += 3_600_000;
    await expect(tokens.get(5)).resolves.toBe("access-2");

    expect(server.requests.map((r) => r.body.refresh_token)).toEqual(["old-refresh", "refresh-1"]);
  });

  it("never spends the same refresh token twice on concurrent requests", async () => {
    const { tokens, build, server, time } = make({ delayMs: 50 });
    await tokens.save(6, "client-1", stored);
    time.now += 3_600_000;

    await expect(Promise.all([tokens.get(6), build().get(6), tokens.get(6)])).resolves.toEqual(
      Array(3).fill("access-1"),
    );
    expect(server.requests).toHaveLength(1);
    expect(server.revoked).toBe(false);
  });

  it("forgets a login the server refuses", async () => {
    const { tokens, time } = make();
    await tokens.save(7, "client-1", { ...stored, refresh: "revoked" });
    time.now += 3_600_000;

    await expect(tokens.get(7)).rejects.toBeInstanceOf(TrackerNotConnectedError);
    const row = await env.DB.prepare("SELECT 1 FROM clickup_connections WHERE telegram_user_id = 7").first();
    expect(row).toBeNull();
  });

  it("keeps the login and releases it when the server does not answer", async () => {
    const down = make({ status: 503 });
    await down.tokens.save(8, "client-1", stored);
    down.time.now += 3_600_000;

    await expect(down.tokens.get(8)).rejects.toBeInstanceOf(TrackerUnavailableError);
    await expect(down.tokens.get(8)).rejects.toBeInstanceOf(TrackerUnavailableError);
    expect(down.server.requests).toHaveLength(2);
  });
});
