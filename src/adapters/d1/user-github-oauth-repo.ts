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
  expires_at: number | null;
  version: string;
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
          "SELECT telegram_user_id, github_login, tokens, key_version, expires_at, version, updated_at FROM user_github_oauth_connections WHERE telegram_user_id = ?",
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
        const parsed = JSON.parse(plain) as {
          accessToken?: unknown;
          refreshToken?: unknown;
          expiresAt?: unknown;
        };
        if (typeof parsed.accessToken !== "string" || !parsed.accessToken.trim()) {
          return null;
        }
        const refreshToken =
          typeof parsed.refreshToken === "string" && parsed.refreshToken.trim()
            ? parsed.refreshToken
            : null;
        const expiresAt =
          typeof parsed.expiresAt === "number" && Number.isFinite(parsed.expiresAt)
            ? parsed.expiresAt
            : row.expires_at;
        return {
          telegramUserId: row.telegram_user_id,
          githubLogin: row.github_login,
          accessToken: parsed.accessToken,
          refreshToken,
          expiresAt,
          version: row.version,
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
      tokenMeta?: { refreshToken?: string | null; expiresAt?: number | null },
    ): Promise<void> {
      const normalizedLogin = githubLogin.trim().toLowerCase();
      const refreshToken = tokenMeta?.refreshToken ?? null;
      const expiresAt = tokenMeta?.expiresAt ?? null;
      const { value, keyVersion } = await cipher.encrypt(
        JSON.stringify({ accessToken, refreshToken, expiresAt }),
        githubOAuthTokensAad(telegramUserId),
      );
      await db
        .prepare(
          `INSERT INTO user_github_oauth_connections
             (telegram_user_id, github_login, tokens, key_version, expires_at, version, refresh_lease_until, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?)
           ON CONFLICT(telegram_user_id) DO UPDATE SET
             github_login = excluded.github_login,
             tokens = excluded.tokens,
             key_version = excluded.key_version,
             expires_at = excluded.expires_at,
             version = excluded.version,
             refresh_lease_until = 0,
             updated_at = excluded.updated_at`,
        )
        .bind(
          telegramUserId,
          normalizedLogin,
          toBlob(value),
          keyVersion,
          expiresAt,
          crypto.randomUUID(),
          now,
        )
        .run();
    },

    async claimRefresh(
      telegramUserId: number,
      version: string,
      now: number,
      until: number,
    ): Promise<boolean> {
      const res = await db
        .prepare(
          `UPDATE user_github_oauth_connections
           SET refresh_lease_until = ?
           WHERE telegram_user_id = ? AND version = ? AND refresh_lease_until <= ?`,
        )
        .bind(until, telegramUserId, version, now)
        .run();
      return res.meta.changes === 1;
    },

    async releaseRefresh(telegramUserId: number, version: string): Promise<void> {
      await db
        .prepare(
          `UPDATE user_github_oauth_connections
           SET refresh_lease_until = 0
           WHERE telegram_user_id = ? AND version = ?`,
        )
        .bind(telegramUserId, version)
        .run();
    },

    async rotateConnection(
      telegramUserId: number,
      version: string,
      accessToken: string,
      now: number,
      tokenMeta?: { refreshToken?: string | null; expiresAt?: number | null },
    ): Promise<boolean> {
      const refreshToken = tokenMeta?.refreshToken ?? null;
      const expiresAt = tokenMeta?.expiresAt ?? null;
      const { value, keyVersion } = await cipher.encrypt(
        JSON.stringify({ accessToken, refreshToken, expiresAt }),
        githubOAuthTokensAad(telegramUserId),
      );
      const res = await db
        .prepare(
          `UPDATE user_github_oauth_connections
           SET tokens = ?, key_version = ?, expires_at = ?, version = ?, refresh_lease_until = 0, updated_at = ?
           WHERE telegram_user_id = ? AND version = ?`,
        )
        .bind(
          toBlob(value),
          keyVersion,
          expiresAt,
          crypto.randomUUID(),
          now,
          telegramUserId,
          version,
        )
        .run();
      return res.meta.changes === 1;
    },

    async removeConnectionVersion(telegramUserId: number, version: string): Promise<void> {
      await db
        .prepare(
          "DELETE FROM user_github_oauth_connections WHERE telegram_user_id = ? AND version = ?",
        )
        .bind(telegramUserId, version)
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
      tokenMeta?: { refreshToken?: string | null; expiresAt?: number | null },
    ): Promise<boolean> {
      const { value, keyVersion } = await cipher.encrypt(
        JSON.stringify({
          githubLogin: githubLogin.toLowerCase(),
          accessToken,
          refreshToken: tokenMeta?.refreshToken ?? null,
          expiresAt: tokenMeta?.expiresAt ?? null,
        }),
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
    ): Promise<{
      githubLogin: string;
      accessToken: string;
      refreshToken?: string | null;
      expiresAt?: number | null;
    } | null> {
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
          refreshToken?: unknown;
          expiresAt?: unknown;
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
          refreshToken:
            typeof parsed.refreshToken === "string" && parsed.refreshToken.trim()
              ? parsed.refreshToken
              : null,
          expiresAt:
            typeof parsed.expiresAt === "number" && Number.isFinite(parsed.expiresAt)
              ? parsed.expiresAt
              : null,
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
