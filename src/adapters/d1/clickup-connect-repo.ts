// Storage of the client registration and the connections in progress. It only
// sees hashes and ciphertext.

import { fromBlob, toBlob } from "./blob";

export interface PendingSecret {
  secret: Uint8Array;
  keyVersion: number;
}

export interface PendingLogin extends PendingSecret {
  telegramUserId: number;
  clientId: string;
}

interface Row {
  telegram_user_id: number;
  client_id: string;
  secret: ArrayBuffer;
  key_version: number;
}

const toPending = (row: Row): PendingLogin => ({
  telegramUserId: row.telegram_user_id,
  clientId: row.client_id,
  secret: fromBlob(row.secret)!,
  keyVersion: row.key_version,
});

export function createD1ClickUpConnectRepo(db: D1Database) {
  return {
    async findClient(issuer: string, redirectUri: string, registeredAfter: number): Promise<string | null> {
      return db
        .prepare(
          `SELECT client_id FROM clickup_clients
           WHERE issuer = ? AND redirect_uri = ? AND registered_at > ?`,
        )
        .bind(issuer, redirectUri, registeredAfter)
        .first<string>("client_id");
    },

    async saveClient(issuer: string, redirectUri: string, clientId: string, now: number): Promise<void> {
      await db
        .prepare("INSERT OR REPLACE INTO clickup_clients VALUES (?, ?, ?, ?)")
        .bind(issuer, redirectUri, clientId, now)
        .run();
    },

    // A new link replaces the user's previous one and any unconfirmed code.
    async start(p: PendingLogin & { stateHash: string; expiresAt: number }): Promise<void> {
      await db
        .prepare(
          `INSERT OR REPLACE INTO clickup_pending
             (telegram_user_id, state_hash, client_id, secret, key_version, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(p.telegramUserId, p.stateHash, p.clientId, toBlob(p.secret), p.keyVersion, p.expiresAt)
        .run();
    },

    // Spends the link: only the first caller gets the row.
    async takeState(stateHash: string, now: number): Promise<PendingLogin | null> {
      const row = await db
        .prepare(
          `UPDATE clickup_pending SET state_hash = NULL
           WHERE state_hash = ? AND expires_at > ?
           RETURNING telegram_user_id, client_id, secret, key_version`,
        )
        .bind(stateHash, now)
        .first<Row>();
      return row ? toPending(row) : null;
    },

    // Nothing happens if the user asked for another link or disconnected.
    async awaitCode(telegramUserId: number, codeHash: string, s: PendingSecret, expiresAt: number): Promise<boolean> {
      const result = await db
        .prepare(
          `UPDATE clickup_pending SET code_hash = ?, secret = ?, key_version = ?, expires_at = ?
           WHERE telegram_user_id = ? AND state_hash IS NULL AND code_hash IS NULL`,
        )
        .bind(codeHash, toBlob(s.secret), s.keyVersion, expiresAt, telegramUserId)
        .run();
      return result.meta.changes === 1;
    },

    // Spends the code.
    async takeCode(telegramUserId: number, codeHash: string, now: number): Promise<PendingLogin | null> {
      const row = await db
        .prepare(
          `DELETE FROM clickup_pending
           WHERE telegram_user_id = ? AND code_hash = ? AND expires_at > ?
           RETURNING telegram_user_id, client_id, secret, key_version`,
        )
        .bind(telegramUserId, codeHash, now)
        .first<Row>();
      return row ? toPending(row) : null;
    },

    async removePending(telegramUserId: number): Promise<void> {
      await db.prepare("DELETE FROM clickup_pending WHERE telegram_user_id = ?").bind(telegramUserId).run();
    },
  };
}

export type ClickUpConnectRepo = ReturnType<typeof createD1ClickUpConnectRepo>;
