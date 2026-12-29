// D1 storage for per-user GitHub OAuth connections and pending OAuth states
// (Phase 3). Tokens are encrypted with AES-GCM + per-user AAD.

import { FieldUnreadableError } from "../../domain/errors";
import type {
  FieldCipher,
  UserGithubConnection,
  UserGithubOAuthRepo,
} from "../../domain/ports";
import { fromBlob, toBlob } from "./blob";

export function githubOAuthTokensAad(telegramUserId: number): string {
  return `github_oauth|${telegramUserId}|tokens`;
}

export function githubOAuthStateAad(telegramUserId: number): string {
  return `github_oauth_state|${telegramUserId}|secret`;
}

interface ConnectionRow {
  telegram_user_id: number;
  github_login: string;
  tokens: ArrayBuffer;
  key_version: number;
  updated_at: number;
}

interface StateSecretRow {
  telegram_user_id: number;
  secret: ArrayBuffer | null;
  key_version: number | null;
}

export function createD1UserGithubOAuthRepo(
  db: D1Database,
  cipher: FieldCipher,
): UserGithubOAuthRepo {
  return {
    async getConnection(telegramUserId: number): Promise<UserGithubConnection | null> {
      const row = await db
        .prepare(
          "SELECT telegram_user_id, github_login, tokens, key_version, updated_at FROM user_github_oauth_connections WHERE telegram_user_id = ?",
        )
        .bind(telegramUserId)
        .first<ConnectionRow>();
      if (!row) return null;
      const bytes = fromBlob(row.tokens);
      if (!bytes) return null;

      try {
        const plain = await cipher.decrypt(
          bytes,
          row.key_version,
          githubOAuthTokensAad(telegramUserId),
        );
        const parsed = JSON.parse(plain) as { accessToken?: unknown };
        if (typeof parsed.accessToken !== "string" || !parsed.accessToken.trim()) {
          return null;
        }
        return {
          telegramUserId: row.telegram_user_id,
          githubLogin: row.github_login,
          accessToken: parsed.accessToken,
          updatedAt: row.updated_at,
        };
      } catch (err) {
        if (err instanceof FieldUnreadableError) return null;
        throw err;
      }
    },

    async saveConnection(
      telegramUserId: number,
      githubLogin: string,
      accessToken: string,
      now: number,
    ): Promise<void> {
      const normalizedLogin = githubLogin.trim().toLowerCase();
      const { value, keyVersion } = await cipher.encrypt(
        JSON.stringify({ accessToken }),
        githubOAuthTokensAad(telegramUserId),
      );
      await db
        .prepare(
          `INSERT INTO user_github_oauth_connections
             (telegram_user_id, github_login, tokens, key_version, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(telegram_user_id) DO UPDATE SET
             github_login = excluded.github_login,
             tokens = excluded.tokens,
             key_version = excluded.key_version,
             updated_at = excluded.updated_at`,
        )
        .bind(telegramUserId, normalizedLogin, toBlob(value), keyVersion, now)
        .run();
    },

    async deleteConnection(telegramUserId: number): Promise<void> {
      await db
        .prepare("DELETE FROM user_github_oauth_connections WHERE telegram_user_id = ?")
        .bind(telegramUserId)
        .run();
    },

    async startState(
      telegramUserId: number,
      stateHash: string,
      expiresAt: number,
    ): Promise<void> {
      await db
        .prepare(
          `INSERT OR REPLACE INTO user_github_oauth_states
             (telegram_user_id, state_hash, code_hash, secret, key_version, expires_at)
           VALUES (?, ?, NULL, NULL, NULL, ?)`,
        )
        .bind(telegramUserId, stateHash, expiresAt)
        .run();
    },

    async takeState(stateHash: string, now: number): Promise<number | null> {
      const row = await db
        .prepare(
          `UPDATE user_github_oauth_states
           SET state_hash = NULL
           WHERE state_hash = ? AND expires_at > ?
           RETURNING telegram_user_id`,
        )
        .bind(stateHash, now)
        .first<{ telegram_user_id: number }>();
      return row ? row.telegram_user_id : null;
    },

    async awaitCode(
      telegramUserId: number,
      codeHash: string,
      githubLogin: string,
      accessToken: string,
      expiresAt: number,
    ): Promise<boolean> {
      const { value, keyVersion } = await cipher.encrypt(
        JSON.stringify({ githubLogin: githubLogin.toLowerCase(), accessToken }),
        githubOAuthStateAad(telegramUserId),
      );
      const res = await db
        .prepare(
          `UPDATE user_github_oauth_states
           SET code_hash = ?, secret = ?, key_version = ?, expires_at = ?
           WHERE telegram_user_id = ? AND state_hash IS NULL`,
        )
        .bind(codeHash, toBlob(value), keyVersion, expiresAt, telegramUserId)
        .run();
      return res.meta.changes === 1;
    },

    async takeCode(
      telegramUserId: number,
      codeHash: string,
      now: number,
    ): Promise<{ githubLogin: string; accessToken: string } | null> {
      const row = await db
        .prepare(
          `DELETE FROM user_github_oauth_states
           WHERE telegram_user_id = ? AND code_hash = ? AND expires_at > ?
           RETURNING telegram_user_id, secret, key_version`,
        )
        .bind(telegramUserId, codeHash, now)
        .first<StateSecretRow>();
      if (!row || !row.secret || row.key_version === null) return null;
      const bytes = fromBlob(row.secret);
      if (!bytes) return null;
      try {
        const plain = await cipher.decrypt(
          bytes,
          row.key_version,
          githubOAuthStateAad(telegramUserId),
        );
        const parsed = JSON.parse(plain) as {
          githubLogin?: unknown;
          accessToken?: unknown;
        };
        if (
          typeof parsed.githubLogin !== "string" ||
          typeof parsed.accessToken !== "string"
        ) {
          return null;
        }
        return {
          githubLogin: parsed.githubLogin,
          accessToken: parsed.accessToken,
        };
      } catch (err) {
        if (err instanceof FieldUnreadableError) return null;
        throw err;
      }
    },

    async removeState(telegramUserId: number): Promise<void> {
      await db
        .prepare("DELETE FROM user_github_oauth_states WHERE telegram_user_id = ?")
        .bind(telegramUserId)
        .run();
    },
  };
}
