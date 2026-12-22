// A fake of the ClickUp MCP server's OAuth login: dynamic registration and a
// token endpoint with PKCE, rotating refresh tokens and reuse revocation.

export interface FakeClickUpOAuth {
  // Parsed bodies of every request, in order.
  requests: Array<{ path: string; body: Record<string, unknown> }>;
  // Authorization codes the token endpoint accepts, with their PKCE challenge.
  addCode(code: string, challenge: string): void;
  // A login that already exists, without going through the code grant.
  addRefreshToken(token: string): void;
  revoked: boolean;
  fetch(request: Request): Promise<Response>;
}

async function challengeOf(verifier: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(hash))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fakeClickUpOAuth(options: { delayMs?: number; status?: number } = {}): FakeClickUpOAuth {
  const codes = new Map<string, string>();
  const refreshTokens = new Set<string>();
  const spent = new Set<string>();
  let issued = 0;

  const issue = () => {
    issued += 1;
    refreshTokens.add(`refresh-${issued}`);
    return Response.json({
      access_token: `access-${issued}`,
      refresh_token: `refresh-${issued}`,
      token_type: "Bearer",
      expires_in: 3600,
    });
  };
  const invalidGrant = () => Response.json({ error: "invalid_grant" }, { status: 400 });

  const fake: FakeClickUpOAuth = {
    requests: [],
    revoked: false,
    addCode: (code, challenge) => void codes.set(code, challenge),
    addRefreshToken: (token) => void refreshTokens.add(token),
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const text = await request.text();
      const body: Record<string, unknown> =
        path === "/register" ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text));
      fake.requests.push({ path, body });
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      if (options.status) return new Response("nope", { status: options.status });
      if (path === "/register") return Response.json({ client_id: "client-1" }, { status: 201 });

      if (body.grant_type === "authorization_code") {
        const challenge = codes.get(String(body.code));
        codes.delete(String(body.code));
        return challenge === (await challengeOf(String(body.code_verifier))) ? issue() : invalidGrant();
      }
      const token = String(body.refresh_token);
      if (spent.has(token)) fake.revoked = true;
      if (fake.revoked || !refreshTokens.delete(token)) return invalidGrant();
      spent.add(token);
      return issue();
    },
  };
  return fake;
}
