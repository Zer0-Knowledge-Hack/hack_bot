import { describe, expect, it } from "vitest";
import { createClickUpOAuth } from "../../../src/adapters/clickup/oauth";
import {
  TrackerNotConnectedError,
  TrackerRateLimitedError,
  TrackerUnavailableError,
} from "../../../src/domain/errors";
import { fakeClickUpOAuth } from "../../fakes/clickup-oauth";

const REDIRECT = "https://bot.example/clickup/callback";

function make(options?: Parameters<typeof fakeClickUpOAuth>[0]) {
  const server = fakeClickUpOAuth(options);
  const oauth = createClickUpOAuth({
    serverUrl: "https://mcp.example/mcp",
    redirectUri: REDIRECT,
    fetch: (request) => server.fetch(request),
  });
  return { server, oauth };
}

describe("ClickUp OAuth client", () => {
  it("registers itself as a public client with the bot callback", async () => {
    const { server, oauth } = make();

    await expect(oauth.register()).resolves.toBe("client-1");

    expect(server.requests[0]).toEqual({
      path: "/register",
      body: {
        client_name: "hack-bot",
        redirect_uris: [REDIRECT],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
    });
  });

  it("builds an authorization link with PKCE S256 and exchanges the code with its verifier", async () => {
    const { server, oauth } = make();

    const { url, verifier } = await oauth.authorization("client-1", "state-1");
    const link = new URL(url);
    expect(link.origin + link.pathname).toBe("https://mcp.example/authorize");
    expect(Object.fromEntries(link.searchParams)).toMatchObject({
      client_id: "client-1",
      redirect_uri: REDIRECT,
      response_type: "code",
      code_challenge_method: "S256",
      resource: "https://mcp.example/mcp",
      state: "state-1",
    });
    expect(url).not.toContain(verifier);

    server.addCode("code-1", link.searchParams.get("code_challenge") ?? "");
    await expect(oauth.exchange("client-1", "code-1", verifier)).resolves.toEqual({
      access: "access-1",
      refresh: "refresh-1",
      expiresInMs: 3_600_000,
    });
    expect(server.requests[0]?.body).not.toHaveProperty("client_secret");
  });

  it("reports a refused refresh token as not connected", async () => {
    await expect(make().oauth.refresh("client-1", "unknown")).rejects.toBeInstanceOf(TrackerNotConnectedError);
  });

  it("maps a 429 and other failures to distinct errors", async () => {
    await expect(make({ status: 429 }).oauth.refresh("c", "r")).rejects.toBeInstanceOf(TrackerRateLimitedError);
    await expect(make({ status: 503 }).oauth.refresh("c", "r")).rejects.toBeInstanceOf(TrackerUnavailableError);
    await expect(make({ status: 503 }).oauth.register()).rejects.toBeInstanceOf(TrackerUnavailableError);
  });
});
