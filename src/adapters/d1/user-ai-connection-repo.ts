// D1 storage for per-user Cloudflare Workers AI credentials and one-time
// `/ai/connect` tokens (Phase 3). Credentials are encrypted with AES-GCM +
// AAD = `ai_connections|{telegramUserId}|credentials`.

import { FieldUnreadableError } from "../../domain/errors";
import type {
  FieldCipher,
  UserAiConnectTokenRepo,
  UserAiConnectionRepo,
  UserAiCredentials,
} from "../../domain/ports";
import { fromBlob, toBlob } from "./blob";

export function aiConnectionAad(telegramUserId: number): string {
  return `ai_connections|${telegramUserId}|credentials`;
}

interface AiConnectionRow {
  telegram_user_id: number;
  credentials: ArrayBuffer;
  key_version: number;
  updated_at: number;
}

export function createD1UserAiConnectionRepo(
  db: D1Database,
  cipher: FieldCipher,
): UserAiConnectionRepo {
  return {
    async getCredentials(telegramUserId: number): Promise<UserAiCredentials | null> {
      const row = await db
        .prepare(
          "SELECT telegram_user_id, credentials, key_version, updated_at FROM user_ai_connections WHERE telegram_user_id = ?",
        )
        .bind(telegramUserId)
        .first<AiConnectionRow>();
      if (!row) return null;

      const bytes = fromBlob(row.credentials);
      if (!bytes) return null;

      try {
        const plain = await cipher.decrypt(
          bytes,
          row.key_version,
          aiConnectionAad(telegramUserId),
        );
        const parsed = JSON.parse(plain) as { accountId?: unknown; apiToken?: unknown };
        if (
          typeof parsed.accountId !== "string" ||
          !parsed.accountId.trim() ||
          typeof parsed.apiToken !== "string" ||
          !parsed.apiToken.trim()
        ) {
          return null;
        }
        return {
          accountId: parsed.accountId.trim(),
          apiToken: parsed.apiToken.trim(),
        };
      } catch (err) {
        if (err instanceof FieldUnreadableError) return null;
        throw err;
      }
    },

    async saveCredentials(
      telegramUserId: number,
      credentials: UserAiCredentials,
      now: number,
    ): Promise<void> {
      const payload = JSON.stringify({
        accountId: credentials.accountId.trim(),
        apiToken: credentials.apiToken.trim(),
      });
      const { value, keyVersion } = await cipher.encrypt(
        payload,
        aiConnectionAad(telegramUserId),
      );
      await db
        .prepare(
          `INSERT INTO user_ai_connections (telegram_user_id, credentials, key_version, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(telegram_user_id) DO UPDATE SET
             credentials = excluded.credentials,
             key_version = excluded.key_version,
             updated_at = excluded.updated_at`,
        )
        .bind(telegramUserId, toBlob(value), keyVersion, now)
        .run();
    },

    async deleteCredentials(telegramUserId: number): Promise<void> {
      await db
        .prepare("DELETE FROM user_ai_connections WHERE telegram_user_id = ?")
        .bind(telegramUserId)
        .run();
    },

    async hasConnection(telegramUserId: number): Promise<boolean> {
      const row = await db
        .prepare("SELECT 1 AS ok FROM user_ai_connections WHERE telegram_user_id = ?")
        .bind(telegramUserId)
        .first<{ ok: number }>();
      return row !== null;
    },
  };
}

export function createD1UserAiConnectTokenRepo(db: D1Database): UserAiConnectTokenRepo {
  return {
    async create(
      telegramUserId: number,
      tokenHash: string,
      expiresAt: number,
      now: number,
    ): Promise<void> {
      await db
        .prepare(
          `INSERT INTO user_ai_connect_tokens
             (telegram_user_id, token_hash, expires_at, used_at, created_at)
           VALUES (?, ?, ?, NULL, ?)
           ON CONFLICT(telegram_user_id) DO UPDATE SET
             token_hash = excluded.token_hash,
             expires_at = excluded.expires_at,
             used_at = NULL,
             created_at = excluded.created_at`,
        )
        .bind(telegramUserId, tokenHash, expiresAt, now)
        .run();
    },

    async isValid(tokenHash: string, now: number): Promise<boolean> {
      const row = await db
        .prepare(
          `SELECT 1 AS ok FROM user_ai_connect_tokens
           WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`,
        )
        .bind(tokenHash, now)
        .first<{ ok: number }>();
      return row !== null;
    },

    async consume(tokenHash: string, now: number): Promise<number | null> {
      const row = await db
        .prepare(
          `UPDATE user_ai_connect_tokens
           SET used_at = ?
           WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
           RETURNING telegram_user_id`,
        )
        .bind(now, tokenHash, now)
        .first<{ telegram_user_id: number }>();
      return row ? row.telegram_user_id : null;
    },

    async deleteForUser(telegramUserId: number): Promise<void> {
      await db
        .prepare("DELETE FROM user_ai_connect_tokens WHERE telegram_user_id = ?")
        .bind(telegramUserId)
        .run();
    },
  };
}
