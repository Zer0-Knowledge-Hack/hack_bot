import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createClickUpAccessTokens } from "../../../src/adapters/clickup/access-tokens";
import { createClickUpAccounts } from "../../../src/adapters/clickup/accounts";
import { createClickUpOAuth } from "../../../src/adapters/clickup/oauth";
import { createAesGcmCipher } from "../../../src/adapters/crypto/aes-gcm-cipher";
import { parseKeyRing } from "../../../src/adapters/crypto/key-ring";
import { createD1ClickUpConnectRepo } from "../../../src/adapters/d1/clickup-connect-repo";
import { createD1ClickUpConnectionRepo } from "../../../src/adapters/d1/clickup-connection-repo";
import { TrackerConfirmationError, TrackerNotConnectedError } from "../../../src/domain/errors";
import { fakeClickUpOAuth } from "../../fakes/clickup-oauth";

const cipher = createAesGcmCipher(
  parseKeyRing(JSON.stringify({ active: 1, keys: { "1": btoa("k".repeat(32)) } })),
);
const TEN_MINUTES = 10 * 60_000;
const DAY = 24 * 60 * 60_000;

function make() {
  const server = fakeClickUpOAuth();
  const time = { now: 1_000_000 };
  const clock = { now: () => time.now };
  const connections = createD1ClickUpConnectionRepo(env.DB);
  const oauth = createClickUpOAuth({
    serverUrl: "https://mcp.example",
    redirectUri: "https://bot.example/clickup/callback",
    fetch: (request) => server.fetch(request),
  });
  const tokens = createClickUpAccessTokens({
    repo: connections,
    cipher,
    oauth,
    clock,
    sleep: async () => {},
  });
  const accounts = createClickUpAccounts({
    repo: createD1ClickUpConnectRepo(env.DB),
    connections,
    cipher,
    oauth,
    tokens,
    clock,
  });

  // What the person does in the browser: open the link and authorize.
  async function authorize(url: string, extra: Record<string, string> = {}) {
    const link = new URL(url);
    const state = link.searchParams.get("state") ?? "";
    server.addCode(`auth-${state}`, link.searchParams.get("code_challenge") ?? "");
    return accounts.completeCallback(
      new URLSearchParams({ state, code: `auth-${state}`, iss: "https://mcp.example", ...extra }),
    );
  }

  return { server, time, tokens, accounts, authorize };
}

beforeEach(async () => {
  await env.DB.batch(
    ["clickup_connections", "clickup_pending", "clickup_clients"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
});

describe("ClickUp account connection", () => {
  it("is active only after the same user sends the code back", async () => {
    const { accounts, authorize, tokens } = make();
    const { url } = await accounts.startConnection(1);

    const done = await authorize(url);
    expect(done?.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    await expect(tokens.get(1)).rejects.toBeInstanceOf(TrackerNotConnectedError);
    await expect(accounts.confirm(2, done!.code)).rejects.toBeInstanceOf(TrackerConfirmationError);

    await accounts.confirm(1, ` ${done!.code.toLowerCase()} `);
    await expect(tokens.get(1)).resolves.toBe("access-1");
  });

  it("shows no code when the login is dropped while the server answers", async () => {
    const { server, accounts, authorize } = make();
    const { url } = await accounts.startConnection(7);
    const answer = server.fetch;
    server.fetch = async (request) => {
      await accounts.disconnect(7);
      return answer(request);
    };
    expect(await authorize(url)).toBeNull();
  });

  it("accepts a link and a code only once", async () => {
    const { accounts, authorize } = make();
    const { url } = await accounts.startConnection(1);
    const done = await authorize(url);

    await expect(authorize(url)).resolves.toBeNull();
    await accounts.confirm(1, done!.code);
    await expect(accounts.confirm(1, done!.code)).rejects.toBeInstanceOf(TrackerConfirmationError);
  });

  it("expires the link and the code after 10 minutes", async () => {
    const { accounts, authorize, time } = make();
    const late = await accounts.startConnection(1);
    time.now += TEN_MINUTES;
    await expect(authorize(late.url)).resolves.toBeNull();

    const { url } = await accounts.startConnection(1);
    const done = await authorize(url);
    time.now += TEN_MINUTES;
    await expect(accounts.confirm(1, done!.code)).rejects.toBeInstanceOf(TrackerConfirmationError);
  });

  it("stays not connected after a wrong code", async () => {
    const { accounts, authorize, tokens } = make();
    await authorize((await accounts.startConnection(1)).url);

    await expect(accounts.confirm(1, "ABCDE-12345")).rejects.toBeInstanceOf(TrackerConfirmationError);
    await expect(tokens.get(1)).rejects.toBeInstanceOf(TrackerNotConnectedError);
  });

  it("stores the state, the code, the verifier and the tokens unreadable", async () => {
    const { accounts, authorize, server } = make();
    const { url } = await accounts.startConnection(1);
    const state = new URL(url).searchParams.get("state")!;

    const dump = async () => {
      const row = await env.DB.prepare("SELECT * FROM clickup_pending").first<Record<string, unknown>>();
      return Object.values(row ?? {})
        .map((v) => (v instanceof ArrayBuffer || Array.isArray(v) ? new TextDecoder().decode(new Uint8Array(v as ArrayBuffer)) : String(v)))
        .join(" ");
    };
    expect(await dump()).not.toContain(state);

    const done = await authorize(url);
    const stored = await dump();
    const verifier = String(server.requests.at(-1)?.body.code_verifier);
    for (const secret of [done!.code, done!.code.replace("-", ""), verifier, "access-1", "refresh-1"]) {
      expect(stored).not.toContain(secret);
    }
  });

  it("ignores a refused authorization or an answer of another server", async () => {
    const { accounts, authorize, server } = make();

    await expect(authorize((await accounts.startConnection(1)).url, { iss: "https://evil.example" })).resolves
      .toBeNull();
    const refused = new URL((await accounts.startConnection(1)).url).searchParams.get("state")!;
    await expect(
      accounts.completeCallback(
        new URLSearchParams({ state: refused, error: "access_denied", iss: "https://mcp.example" }),
      ),
    ).resolves.toBeNull();

    expect(server.requests.map((r) => r.path)).toEqual(["/register"]);
  });

  it("registers once, and again before the server forgets the registration", async () => {
    const { accounts, server, time } = make();
    await accounts.startConnection(1);
    await accounts.startConnection(2);
    expect(server.requests).toHaveLength(1);

    time.now += 26 * DAY;
    await accounts.startConnection(1);
    expect(server.requests).toHaveLength(2);
  });

  it("deletes the stored login and any pending one on disconnect", async () => {
    const { accounts, authorize, tokens } = make();
    await accounts.confirm(1, (await authorize((await accounts.startConnection(1)).url))!.code);
    const pending = await authorize((await accounts.startConnection(1)).url);

    await accounts.disconnect(1);

    await expect(tokens.get(1)).rejects.toBeInstanceOf(TrackerNotConnectedError);
    await expect(accounts.confirm(1, pending!.code)).rejects.toBeInstanceOf(TrackerConfirmationError);
  });
});
