// OAuth client of the ClickUp MCP server's login (clickup-mcp README "Login
// for MCP clients"): a public client with dynamic registration and PKCE S256.
// Failures carry fixed messages: responses may quote codes or tokens.

import {
  TrackerNotConnectedError,
  TrackerRateLimitedError,
  TrackerUnavailableError,
} from "../../domain/errors";

const TIMEOUT_MS = 10_000;

export interface ClickUpTokens {
  access: string;
  refresh: string;
  expiresInMs: number;
}

export interface ClickUpOAuthOptions {
  serverUrl: string;
  // The bot's callback page.
  redirectUri: string;
  fetch(request: Request): Promise<Response>;
}

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export const randomToken = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

export function createClickUpOAuth(options: ClickUpOAuthOptions) {
  const issuer = new URL(options.serverUrl).origin;
  const resource = `${issuer}/mcp`;

  async function post(path: string, contentType: string, body: string): Promise<Record<string, unknown>> {
    let status: number;
    let data: Record<string, unknown>;
    try {
      const response = await options.fetch(
        new Request(`${issuer}${path}`, {
          method: "POST",
          headers: { "Content-Type": contentType, Accept: "application/json" },
          body,
          // A redirect would send the codes and tokens somewhere else.
          redirect: "manual",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        }),
      );
      status = response.status;
      if (status === 429) throw new TrackerRateLimitedError("Rate limited");
      data = await response.json();
    } catch (err) {
      if (err instanceof TrackerRateLimitedError) throw err;
      throw new TrackerUnavailableError("Login server unavailable");
    }
    if (data.error === "invalid_grant") throw new TrackerNotConnectedError();
    if (status >= 300) throw new TrackerUnavailableError("Login server refused the request");
    return data;
  }

  async function token(params: Record<string, string>): Promise<ClickUpTokens> {
    const data = await post(
      "/token",
      "application/x-www-form-urlencoded",
      new URLSearchParams({ ...params, resource }).toString(),
    );
    const { access_token: access, refresh_token: refresh, expires_in: seconds } = data;
    if (typeof access !== "string" || typeof refresh !== "string" || typeof seconds !== "number") {
      throw new TrackerUnavailableError("Unreadable token answer");
    }
    return { access, refresh, expiresInMs: seconds * 1000 };
  }

  return {
    issuer,
    redirectUri: options.redirectUri,

    // Returns the client id.
    async register(): Promise<string> {
      const data = await post(
        "/register",
        "application/json",
        JSON.stringify({
          client_name: "hack-bot",
          redirect_uris: [options.redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      );
      if (typeof data.client_id !== "string") throw new TrackerUnavailableError("Unreadable registration answer");
      return data.client_id;
    },

    // The link the person opens, and the PKCE verifier to keep for the exchange.
    async authorization(clientId: string, state: string): Promise<{ url: string; verifier: string }> {
      const verifier = randomToken();
      const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
      const query = new URLSearchParams({
        client_id: clientId,
        redirect_uri: options.redirectUri,
        response_type: "code",
        code_challenge: base64url(challenge),
        code_challenge_method: "S256",
        resource,
        state,
      });
      return { url: `${issuer}/authorize?${query}`, verifier };
    },

    exchange(clientId: string, code: string, verifier: string): Promise<ClickUpTokens> {
      return token({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        code_verifier: verifier,
        redirect_uri: options.redirectUri,
      });
    },

    refresh(clientId: string, refreshToken: string): Promise<ClickUpTokens> {
      return token({ grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken });
    },
  };
}

export type ClickUpOAuth = ReturnType<typeof createClickUpOAuth>;
