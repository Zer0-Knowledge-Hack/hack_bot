import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildClickUp } from "../../src/composition";
import type { Env } from "../../src/env";
import { app } from "../../src/index";
import { fakeClickUpOAuth } from "../fakes/clickup-oauth";

const base = env as unknown as Env;
const configured: Env = { ...base, CLICKUP_MCP_URL: "https://mcp.example", BOT_PUBLIC_URL: "https://bot.example" };

afterEach(() => vi.unstubAllGlobals());

describe("GET /clickup/callback", () => {
  it("does not exist without the ClickUp configuration", async () => {
    const response = await app.request("/clickup/callback?state=x&code=y", {}, base);
    expect(response.status).toBe(404);
  });

  it("shows the confirmation code, on a page that is never cached", async () => {
    const server = fakeClickUpOAuth();
    vi.stubGlobal("fetch", (request: Request) => server.fetch(request));
    const { accounts, tokens } = buildClickUp(configured)!;
    const link = new URL((await accounts.startConnection(42)).url);
    server.addCode("auth-1", link.searchParams.get("code_challenge") ?? "");

    const response = await app.request(
      `/clickup/callback?state=${link.searchParams.get("state")}&code=auth-1&iss=https%3A%2F%2Fmcp.example`,
      {},
      configured,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    const code = /[0-9A-Z]{5}-[0-9A-Z]{5}/.exec(await response.text())?.[0] ?? "";
    await accounts.confirm(42, code);
    await expect(tokens.get(42)).resolves.toBe("access-1");
  });

  it("refuses an unknown link without echoing the request", async () => {
    const response = await app.request("/clickup/callback?state=%3Cb%3E&code=zzz", {}, configured);
    expect(response.status).toBe(400);
    const body = await response.text();
    expect(body).not.toContain("<b>");
    expect(body).not.toContain("zzz");
  });
});
