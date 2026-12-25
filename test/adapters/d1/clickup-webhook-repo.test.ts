import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createAesGcmCipher } from "../../../src/adapters/crypto/aes-gcm-cipher";
import { parseKeyRing } from "../../../src/adapters/crypto/key-ring";
import { createD1TrackerWebhookRepo } from "../../../src/adapters/d1/clickup-webhook-repo";
import { asTeamId } from "../../../src/domain/ids";
import type { Env } from "../../../src/env";

const DAY = 86_400_000;
const NOW = 100 * DAY;
const team = asTeamId("team-events");

const repo = () =>
  createD1TrackerWebhookRepo(env.DB, createAesGcmCipher(parseKeyRing((env as unknown as Env).PII_KEYRING)));

async function storedEvents(): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT webhook_id || '/' || history_item_id AS id FROM clickup_webhook_events ORDER BY id",
  ).all<{ id: string }>();
  return results.map((row) => row.id);
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM clickup_webhook_events").run();
  await env.DB.prepare("INSERT OR IGNORE INTO teams (id, telegram_chat_id, created_at) VALUES ('team-events', -901, 0)").run();
});

describe("D1 ClickUp webhook events", () => {
  it("claims a change once", async () => {
    expect(await repo().claimEvent("wh", "a", NOW)).toBe(true);
    expect(await repo().claimEvent("wh", "a", NOW + 1)).toBe(false);
  });

  it("forgets the webhook's changes after 30 days and keeps the recent ones", async () => {
    await repo().claimEvent("wh", "old", NOW - 30 * DAY - 1);
    await repo().claimEvent("wh", "recent", NOW - 30 * DAY);
    await repo().claimEvent("other", "old", NOW - 30 * DAY - 1);

    expect(await repo().claimEvent("wh", "new", NOW)).toBe(true);

    expect(await storedEvents()).toEqual(["other/old", "wh/new", "wh/recent"]);
    expect(await repo().claimEvent("wh", "recent", NOW)).toBe(false);
  });

  it("removes a webhook together with its changes only", async () => {
    await repo().save(
      { teamId: team, webhookId: "wh", workspaceId: "9", listId: "5", threadId: 7, adminTelegramUserId: 42 },
      "secret",
      NOW,
    );
    await repo().claimEvent("wh", "a", NOW);
    await repo().claimEvent("other", "b", NOW);

    await repo().remove(team);

    expect(await repo().findByTeam(team)).toBeNull();
    expect(await storedEvents()).toEqual(["other/b"]);
  });
});
