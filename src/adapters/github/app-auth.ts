import { GithubUnavailableError } from "../../domain/errors";
import type { Clock } from "../../domain/ports";

// Org GitHub App authentication (RS256 JWT via WebCrypto `crypto.subtle` +
// installation access token caching). Never logs private keys, JWTs, or
// installation tokens.

const DEFAULT_API_BASE = "https://api.github.com";
const USER_AGENT = "hack-bot";
const API_VERSION = "2022-11-28";
const TOKEN_REQUEST_TIMEOUT_MS = 10_000;
// GitHub allows up to 10 minutes; use 9 minutes and 60 s clock-skew backdate.
const JWT_IAT_SKEW_S = 60;
const JWT_EXP_S = 540;
// Refresh cached installation token 60 s before expiry.
const TOKEN_REFRESH_MARGIN_MS = 60_000;
// Fallback TTL if GitHub omits `expires_at` (standard installation token is 1h).
const DEFAULT_TOKEN_TTL_MS = 55 * 60 * 1000;

export interface GithubAppAuthConfig {
  appId: string;
  privateKeyPem: string;
  installationId: string;
  apiBaseUrl?: string;
}

export interface GithubAppAuthDeps {
  fetch: typeof fetch;
  clock: Clock;
}

export interface GithubAppAuth {
  getInstallationToken(): Promise<string>;
  // Drops the cached installation token so the next call exchanges a fresh one
  // (e.g. after a 401 from GitHub when a token was revoked early).
  invalidate(): void;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function encodeJsonBase64Url(value: unknown): string {
  return encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

function decodeBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function encodeDerLength(len: number): Uint8Array {
  if (len < 0x80) return new Uint8Array([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// Wraps a PKCS#1 RSAPrivateKey DER buffer into a PKCS#8 PrivateKeyInfo DER
// buffer so WebCrypto `crypto.subtle.importKey("pkcs8", ...)` accepts keys
// generated directly by GitHub Apps (`-----BEGIN RSA PRIVATE KEY-----`).
function wrapPkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  // SEQUENCE { OID 1.2.840.113549.1.1.1 (rsaEncryption), NULL }
  const algorithmId = new Uint8Array([
    0x30, 0x0d,
    0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
    0x05, 0x00,
  ]);
  const privateKeyOctet = concatBytes([
    new Uint8Array([0x04]),
    encodeDerLength(pkcs1.length),
    pkcs1,
  ]);
  const body = concatBytes([version, algorithmId, privateKeyOctet]);
  return concatBytes([new Uint8Array([0x30]), encodeDerLength(body.length), body]);
}

function pemToPkcs8Der(rawPem: string): Uint8Array {
  // Env vars often store newlines as literal `\n`.
  const normalized = rawPem.replace(/\\n/g, "\n").trim();
  const isPkcs8 = normalized.includes("-----BEGIN PRIVATE KEY-----");
  const isPkcs1 = normalized.includes("-----BEGIN RSA PRIVATE KEY-----");
  if (!isPkcs8 && !isPkcs1) {
    throw new GithubUnavailableError("Unsupported GitHub App private key format", "auth-failed");
  }
  const base64Body = normalized
    .replace(/-----BEGIN [A-Z ]+-----/g, "")
    .replace(/-----END [A-Z ]+-----/g, "")
    .replace(/\s+/g, "");
  if (!base64Body) {
    throw new GithubUnavailableError("Empty GitHub App private key", "auth-failed");
  }
  let der: Uint8Array;
  try {
    der = decodeBase64(base64Body);
  } catch {
    throw new GithubUnavailableError("Malformed GitHub App private key", "auth-failed");
  }
  return isPkcs1 ? wrapPkcs1ToPkcs8(der) : der;
}

export async function importGithubAppPrivateKey(privateKeyPem: string): Promise<CryptoKey> {
  const pkcs8 = pemToPkcs8Der(privateKeyPem);
  try {
    return await crypto.subtle.importKey(
      "pkcs8",
      pkcs8,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch {
    throw new GithubUnavailableError("Failed to import GitHub App private key", "auth-failed");
  }
}

export async function signGithubAppJwt(
  appId: string,
  privateKey: CryptoKey,
  nowMs: number,
): Promise<string> {
  const nowSec = Math.floor(nowMs / 1000);
  const header = encodeJsonBase64Url({ alg: "RS256", typ: "JWT" });
  const payload = encodeJsonBase64Url({
    iat: nowSec - JWT_IAT_SKEW_S,
    exp: nowSec + JWT_EXP_S,
    iss: appId,
  });
  const signingInput = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" },
    privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${encodeBase64Url(new Uint8Array(signature))}`;
}

export function createGithubAppAuth(
  config: GithubAppAuthConfig,
  deps: GithubAppAuthDeps,
): GithubAppAuth {
  const apiBase = (config.apiBaseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  let cachedKey: Promise<CryptoKey> | null = null;
  let cachedToken: { token: string; expiresAtMs: number } | null = null;
  let inflightToken: Promise<string> | null = null;

  function getKey(): Promise<CryptoKey> {
    if (!cachedKey) {
      cachedKey = importGithubAppPrivateKey(config.privateKeyPem).catch((err) => {
        cachedKey = null;
        throw err;
      });
    }
    return cachedKey;
  }

// Explicitly downgraded to read-only even when the GitHub App itself grants
// `pull_requests: write` for user-to-server review submissions (Phase 3).
const INSTALLATION_READ_ONLY_PERMISSIONS = {
  issues: "read",
  pull_requests: "read",
  checks: "read",
  statuses: "read",
} as const;

  async function requestInstallationToken(): Promise<string> {
    const key = await getKey();
    const nowMs = deps.clock.now();
    const jwt = await signGithubAppJwt(config.appId, key, nowMs);

    let response: Response;
    try {
      response = await deps.fetch(
        `${apiBase}/app/installations/${encodeURIComponent(config.installationId)}/access_tokens`,
        {
          method: "POST",
          signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
          headers: {
            Authorization: `Bearer ${jwt}`,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": API_VERSION,
            "User-Agent": USER_AGENT,
          },
          body: JSON.stringify({ permissions: INSTALLATION_READ_ONLY_PERMISSIONS }),
        },
      );
    } catch {
      throw new GithubUnavailableError("GitHub installation token request failed", "network");
    }

    if (response.status === 401 || response.status === 403) {
      throw new GithubUnavailableError("GitHub App authentication rejected", "auth-failed");
    }
    if (response.status === 429) {
      throw new GithubUnavailableError("GitHub App token endpoint rate limited", "rate-limited");
    }
    if (!response.ok) {
      throw new GithubUnavailableError("GitHub installation token request failed", "http-error");
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new GithubUnavailableError("Invalid GitHub token response", "bad-response");
    }

    if (
      body === null ||
      typeof body !== "object" ||
      typeof (body as { token?: unknown }).token !== "string" ||
      (body as { token: string }).token.length === 0
    ) {
      throw new GithubUnavailableError("Missing token in GitHub response", "bad-response");
    }

    const token = (body as { token: string }).token;
    const rawExpiresAt = (body as { expires_at?: unknown }).expires_at;
    const parsedExpires =
      typeof rawExpiresAt === "string" ? Date.parse(rawExpiresAt) : Number.NaN;
    const expiresAtMs = Number.isFinite(parsedExpires)
      ? parsedExpires
      : deps.clock.now() + DEFAULT_TOKEN_TTL_MS;

    cachedToken = { token, expiresAtMs };
    return token;
  }

  return {
    invalidate(): void {
      cachedToken = null;
    },

    async getInstallationToken(): Promise<string> {
      const nowMs = deps.clock.now();
      if (cachedToken && cachedToken.expiresAtMs - nowMs > TOKEN_REFRESH_MARGIN_MS) {
        return cachedToken.token;
      }
      if (!inflightToken) {
        inflightToken = requestInstallationToken().finally(() => {
          inflightToken = null;
        });
      }
      return inflightToken;
    },
  };
}
