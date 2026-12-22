// Connecting a ClickUp account (issue #58). The login's tokens stay pending
// until the person who asked for the link sends back the code the callback page
// shows, so a link sent to someone else cannot connect their account.

import { TrackerConfirmationError } from "../../domain/errors";
import type { Clock, FieldCipher, TrackerAccounts } from "../../domain/ports";
import type { ClickUpConnectRepo, PendingLogin } from "../d1/clickup-connect-repo";
import type { ClickUpConnectionRepo } from "../d1/clickup-connection-repo";
import type { createClickUpAccessTokens } from "./access-tokens";
import { randomToken, type ClickUpOAuth, type ClickUpTokens } from "./oauth";

const TTL_MS = 10 * 60_000;
// The server forgets an unused registration after 30 days.
const CLIENT_REUSE_MS = 25 * 24 * 60 * 60_000;
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export interface ClickUpAccountsDeps {
  repo: ClickUpConnectRepo;
  connections: ClickUpConnectionRepo;
  tokens: ReturnType<typeof createClickUpAccessTokens>;
  cipher: FieldCipher;
  oauth: ClickUpOAuth;
  clock: Clock;
}

export interface ClickUpAccounts extends TrackerAccounts {
  // The confirmation code to show, or null when the answer cannot be used.
  completeCallback(params: URLSearchParams): Promise<{ code: string } | null>;
}

async function hash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function confirmationCode(): string {
  const chars = Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => CODE_ALPHABET[b % 32]).join("");
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
}

export function createClickUpAccounts(deps: ClickUpAccountsDeps): ClickUpAccounts {
  const { issuer, redirectUri } = deps.oauth;
  const aad = (telegramUserId: number) => `clickup_pending|${telegramUserId}|secret`;

  async function seal(telegramUserId: number, plain: string) {
    const { value, keyVersion } = await deps.cipher.encrypt(plain, aad(telegramUserId));
    return { secret: value, keyVersion };
  }

  const open = (p: PendingLogin) => deps.cipher.decrypt(p.secret, p.keyVersion, aad(p.telegramUserId));

  async function clientId(): Promise<string> {
    const now = deps.clock.now();
    const known = await deps.repo.findClient(issuer, redirectUri, now - CLIENT_REUSE_MS);
    if (known) return known;
    const registered = await deps.oauth.register();
    await deps.repo.saveClient(issuer, redirectUri, registered, now);
    return registered;
  }

  return {
    async startConnection(telegramUserId) {
      const client = await clientId();
      const state = randomToken();
      const { url, verifier } = await deps.oauth.authorization(client, state);
      await deps.repo.start({
        telegramUserId,
        clientId: client,
        stateHash: await hash(state),
        ...(await seal(telegramUserId, verifier)),
        expiresAt: deps.clock.now() + TTL_MS,
      });
      return { url };
    },

    async completeCallback(params) {
      const state = params.get("state");
      if (!state || params.get("iss") !== issuer) return null;
      const pending = await deps.repo.takeState(await hash(state), deps.clock.now());
      if (!pending) return null;
      const authorizationCode = params.get("code");
      if (!authorizationCode) return null;

      // The server's code lives one minute, so it is exchanged right away.
      const tokens = await deps.oauth.exchange(pending.clientId, authorizationCode, await open(pending));
      const code = confirmationCode();
      const expiresAt = deps.clock.now() + tokens.expiresInMs;
      const kept = await deps.repo.awaitCode(
        pending.telegramUserId,
        await hash(code),
        await seal(pending.telegramUserId, JSON.stringify({ ...tokens, expiresAt })),
        deps.clock.now() + TTL_MS,
      );
      return kept ? { code } : null;
    },

    async confirm(telegramUserId, code) {
      const pending = await deps.repo.takeCode(telegramUserId, await hash(code.trim().toUpperCase()), deps.clock.now());
      if (!pending) throw new TrackerConfirmationError("Confirmation refused");
      const { expiresAt, ...tokens } = JSON.parse(await open(pending)) as ClickUpTokens & { expiresAt: number };
      await deps.tokens.save(telegramUserId, pending.clientId, {
        ...tokens,
        expiresInMs: expiresAt - deps.clock.now(),
      });
    },

    async disconnect(telegramUserId) {
      await deps.repo.removePending(telegramUserId);
      await deps.connections.delete(telegramUserId);
    },
  };
}
