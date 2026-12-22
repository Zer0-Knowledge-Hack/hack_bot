import { asTeamId } from "../../domain/ids";
import type { FieldCipher, TrackerWebhook, TrackerWebhookRepo } from "../../domain/ports";

interface WebhookRow {
  team_id: string;
  webhook_id: string;
  workspace_id: string;
  list_id: string;
  thread_id: number;
  admin_telegram_user_id: number;
}

const COLUMNS = "team_id, webhook_id, workspace_id, list_id, thread_id, admin_telegram_user_id";

const toWebhook = (row: WebhookRow): TrackerWebhook => ({
  teamId: asTeamId(row.team_id),
  webhookId: row.webhook_id,
  workspaceId: row.workspace_id,
  listId: row.list_id,
  threadId: row.thread_id,
  adminTelegramUserId: row.admin_telegram_user_id,
});

export function createD1TrackerWebhookRepo(db: D1Database, cipher: FieldCipher): TrackerWebhookRepo {
  const aad = (teamId: string) => `clickup_webhooks|${teamId}|secret`;

  async function findBy(column: "team_id" | "webhook_id", value: string): Promise<TrackerWebhook | null> {
    const row = await db
      .prepare(`SELECT ${COLUMNS} FROM clickup_webhooks WHERE ${column} = ?`)
      .bind(value)
      .first<WebhookRow>();
    return row ? toWebhook(row) : null;
  }

  return {
    findByTeam: (teamId) => findBy("team_id", teamId),
    findByWebhookId: (webhookId) => findBy("webhook_id", webhookId),

    async readSecret(webhook) {
      const row = await db
        .prepare("SELECT secret, key_version FROM clickup_webhooks WHERE team_id = ?")
        .bind(webhook.teamId)
        .first<{ secret: ArrayBuffer; key_version: number }>();
      if (!row) return null;
      return cipher.decrypt(new Uint8Array(row.secret), row.key_version, aad(webhook.teamId));
    },

    async save(webhook, secret, now) {
      const { value, keyVersion } = await cipher.encrypt(secret, aad(webhook.teamId));
      await db
        .prepare(
          `INSERT OR REPLACE INTO clickup_webhooks (${COLUMNS}, secret, key_version, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          webhook.teamId,
          webhook.webhookId,
          webhook.workspaceId,
          webhook.listId,
          webhook.threadId,
          webhook.adminTelegramUserId,
          value,
          keyVersion,
          now,
        )
        .run();
    },

    async remove(teamId) {
      await db.prepare("DELETE FROM clickup_webhooks WHERE team_id = ?").bind(teamId).run();
    },

    async claimEvent(webhookId, historyItemId, now) {
      const result = await db
        .prepare(
          "INSERT OR IGNORE INTO clickup_webhook_events (webhook_id, history_item_id, received_at) VALUES (?, ?, ?)",
        )
        .bind(webhookId, historyItemId, now)
        .run();
      return result.meta.changes > 0;
    },
  };
}
