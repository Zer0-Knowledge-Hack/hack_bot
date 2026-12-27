// Storage of the ClickUp logins. It only sees ciphertext.

import type { TrackerIdentityRepo } from "../../domain/ports";
import { fromBlob, toBlob } from "./blob";

export interface ClickUpConnection {
  clientId: string;
  tokens: Uint8Array;
  keyVersion: number;
  expiresAt: number;
}

export interface StoredClickUpConnection extends ClickUpConnection {
  version: string;
}

interface Row {
  client_id: string;
  tokens: ArrayBuffer;
  key_version: number;
  expires_at: number;
  version: string;
}

export function createD1ClickUpConnectionRepo(db: D1Database) {
  return {
    async find(telegramUserId: number): Promise<StoredClickUpConnection | null> {
      const row = await db
        .prepare("SELECT * FROM clickup_connections WHERE telegram_user_id = ?")
        .bind(telegramUserId)
        .first<Row>();
      return row
        ? {
            clientId: row.client_id,
            tokens: fromBlob(row.tokens)!,
            keyVersion: row.key_version,
            expiresAt: row.expires_at,
            version: row.version,
          }
        : null;
    },

    // A new login replaces whatever was there.
    async save(telegramUserId: number, c: ClickUpConnection): Promise<void> {
      await db
        .prepare(
          `INSERT OR REPLACE INTO clickup_connections
             (telegram_user_id, client_id, tokens, key_version, expires_at, version)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(telegramUserId, c.clientId, toBlob(c.tokens), c.keyVersion, c.expiresAt, crypto.randomUUID())
        .run();
    },

    // True for exactly one of the requests that read the same version.
    async claimRefresh(telegramUserId: number, version: string, now: number, until: number): Promise<boolean> {
      const result = await db
        .prepare(
          `UPDATE clickup_connections SET refresh_lease_until = ?
           WHERE telegram_user_id = ? AND version = ? AND refresh_lease_until <= ?`,
        )
        .bind(until, telegramUserId, version, now)
        .run();
      return result.meta.changes === 1;
    },

    async releaseRefresh(telegramUserId: number, version: string): Promise<void> {
      await db
        .prepare("UPDATE clickup_connections SET refresh_lease_until = 0 WHERE telegram_user_id = ? AND version = ?")
        .bind(telegramUserId, version)
        .run();
    },

    // False when the login was deleted or replaced meanwhile.
    async rotate(telegramUserId: number, version: string, c: ClickUpConnection): Promise<boolean> {
      const result = await db
        .prepare(
          `UPDATE clickup_connections
           SET tokens = ?, key_version = ?, expires_at = ?, version = ?, refresh_lease_until = 0
           WHERE telegram_user_id = ? AND version = ?`,
        )
        .bind(toBlob(c.tokens), c.keyVersion, c.expiresAt, crypto.randomUUID(), telegramUserId, version)
        .run();
      return result.meta.changes === 1;
    },

    // Disconnect: whatever version is there.
    async delete(telegramUserId: number): Promise<void> {
      await db.prepare("DELETE FROM clickup_connections WHERE telegram_user_id = ?").bind(telegramUserId).run();
    },

    async remove(telegramUserId: number, version: string): Promise<void> {
      await db
        .prepare("DELETE FROM clickup_connections WHERE telegram_user_id = ? AND version = ?")
        .bind(telegramUserId, version)
        .run();
    },
  };
}

export type ClickUpConnectionRepo = ReturnType<typeof createD1ClickUpConnectionRepo>;

export function createD1TrackerIdentityRepo(db: D1Database): TrackerIdentityRepo {
  return {
    async listConnected(teamId, failedSince) {
      const { results } = await db
        .prepare(
          `SELECT c.telegram_user_id, c.clickup_user_id FROM memberships ms
           JOIN members m ON m.id = ms.member_id
           JOIN clickup_connections c ON c.telegram_user_id = m.telegram_user_id
           WHERE ms.team_id = ?
             AND (c.clickup_user_id IS NOT NULL OR COALESCE(c.clickup_lookup_failed_at, 0) <= ?)`,
        )
        .bind(teamId, failedSince)
        .all<{ telegram_user_id: number; clickup_user_id: number | null }>();
      return results.map((row) => ({ telegramUserId: row.telegram_user_id, trackerUserId: row.clickup_user_id }));
    },

    async markLookupFailed(telegramUserId, now) {
      await db
        .prepare("UPDATE clickup_connections SET clickup_lookup_failed_at = ? WHERE telegram_user_id = ?")
        .bind(now, telegramUserId)
        .run();
    },

    async saveTrackerUserId(telegramUserId, trackerUserId) {
      await db
        .prepare("UPDATE clickup_connections SET clickup_user_id = ? WHERE telegram_user_id = ?")
        .bind(trackerUserId, telegramUserId)
        .run();
    },
  };
}
