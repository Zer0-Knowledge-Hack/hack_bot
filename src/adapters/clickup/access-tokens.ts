// The access token of one Telegram user, refreshed when it expires. Refresh
// tokens are single use and reusing one revokes the login, so a lease in D1
// lets one request refresh while the others wait for its result.

import { FieldUnreadableError, TrackerNotConnectedError, TrackerUnavailableError } from "../../domain/errors";
import type { Clock, FieldCipher } from "../../domain/ports";
import type { ClickUpConnection, ClickUpConnectionRepo } from "../d1/clickup-connection-repo";
import type { ClickUpOAuth, ClickUpTokens } from "./oauth";

const EXPIRY_MARGIN_MS = 60_000;
// Longer than the token request's timeout, so a live refresh is never overtaken.
const LEASE_MS = 30_000;
const WAIT_MS = 200;
const MAX_WAITS = 60;

export interface ClickUpAccessTokensDeps {
  repo: ClickUpConnectionRepo;
  cipher: FieldCipher;
  oauth: ClickUpOAuth;
  clock: Clock;
  sleep(ms: number): Promise<void>;
}

export function createClickUpAccessTokens(deps: ClickUpAccessTokensDeps) {
  const aad = (telegramUserId: number) => `clickup_connections|${telegramUserId}|tokens`;

  async function seal(telegramUserId: number, clientId: string, tokens: ClickUpTokens): Promise<ClickUpConnection> {
    const { value, keyVersion } = await deps.cipher.encrypt(
      JSON.stringify([tokens.access, tokens.refresh]),
      aad(telegramUserId),
    );
    return { clientId, tokens: value, keyVersion, expiresAt: deps.clock.now() + tokens.expiresInMs };
  }

  async function open(telegramUserId: number, row: ClickUpConnection): Promise<[access: string, refresh: string]> {
    try {
      return JSON.parse(await deps.cipher.decrypt(row.tokens, row.keyVersion, aad(telegramUserId)));
    } catch (err) {
      // An unreadable login can only be replaced by connecting again.
      if (err instanceof FieldUnreadableError) throw new TrackerNotConnectedError();
      throw err;
    }
  }

  return {
    async save(telegramUserId: number, clientId: string, tokens: ClickUpTokens): Promise<void> {
      await deps.repo.save(telegramUserId, await seal(telegramUserId, clientId, tokens));
    },

    async get(telegramUserId: number): Promise<string> {
      for (let waits = 0; waits < MAX_WAITS; ) {
        const row = await deps.repo.find(telegramUserId);
        if (!row) throw new TrackerNotConnectedError();
        const [access, refresh] = await open(telegramUserId, row);
        const now = deps.clock.now();
        if (row.expiresAt - EXPIRY_MARGIN_MS > now) return access;

        if (!(await deps.repo.claimRefresh(telegramUserId, row.version, now, now + LEASE_MS))) {
          waits += 1;
          await deps.sleep(WAIT_MS);
          continue;
        }
        try {
          const tokens = await deps.oauth.refresh(row.clientId, refresh);
          const next = await seal(telegramUserId, row.clientId, tokens);
          if (await deps.repo.rotate(telegramUserId, row.version, next)) return tokens.access;
          // Disconnected or replaced meanwhile: read it again.
        } catch (err) {
          if (err instanceof TrackerNotConnectedError) await deps.repo.remove(telegramUserId, row.version);
          else await deps.repo.releaseRefresh(telegramUserId, row.version);
          throw err;
        }
      }
      throw new TrackerUnavailableError("Token refresh still in progress");
    },
  };
}
