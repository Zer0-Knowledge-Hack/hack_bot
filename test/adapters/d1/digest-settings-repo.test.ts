import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createD1DigestSettingsRepo } from "../../../src/adapters/d1/digest-settings-repo";
import { asTeamId } from "../../../src/domain/ids";

describe("D1DigestSettingsRepo", () => {
  const repo = createD1DigestSettingsRepo(env.DB);

  async function seedTeam(teamId: string, chatId: number) {
    await env.DB.prepare(
      "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
    )
      .bind(teamId, chatId, 0)
      .run();
  }

  it("stores and queries team digest schedules by UTC hour", async () => {
    const teamA = asTeamId("team-dig-a");
    const teamB = asTeamId("team-dig-b");
    await seedTeam(teamA, 8101);
    await seedTeam(teamB, 8102);

    expect(await repo.getTeamSettings(teamA)).toBeNull();

    await repo.upsertTeamSettings({
      teamId: teamA,
      enabled: true,
      hourUtc: 14,
      updatedAt: 1000,
    });
    await repo.upsertTeamSettings({
      teamId: teamB,
      enabled: false,
      hourUtc: 14,
      updatedAt: 1000,
    });

    expect(await repo.getTeamSettings(teamA)).toEqual({
      teamId: teamA,
      enabled: true,
      hourUtc: 14,
      updatedAt: 1000,
    });

    const due = await repo.listEnabledTeamsForHour(14);
    expect(due.map((t) => t.teamId)).toContain(teamA);
    expect(due.map((t) => t.teamId)).not.toContain(teamB);
  });

  it("tracks per-user opt-out preferences per team", async () => {
    const teamId = asTeamId("team-dig-opt");
    await seedTeam(teamId, 8103);

    expect(await repo.isUserOptedOut(teamId, 501)).toBe(false);

    await repo.setUserOptOut(teamId, 501, true, 1000);
    expect(await repo.isUserOptedOut(teamId, 501)).toBe(true);
    expect(await repo.listOptedOutUserIds(teamId)).toEqual(new Set([501]));

    await repo.setUserOptOut(teamId, 501, false, 2000);
    expect(await repo.isUserOptedOut(teamId, 501)).toBe(false);
    expect(await repo.listOptedOutUserIds(teamId)).toEqual(new Set());
  });

  it("lists team recipients and enforces once-per-UTC-day delivery idempotency", async () => {
    const teamId = asTeamId("team-dig-rec");
    await seedTeam(teamId, 8104);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO members (id, telegram_user_id, created_at) VALUES (?, ?, ?)").bind(
        "mem-dig-1",
        7001,
        0,
      ),
      env.DB.prepare(
        "INSERT INTO memberships (id, team_id, member_id, role, joined_at) VALUES (?, ?, ?, 'member', ?)",
      ).bind("ms-dig-1", teamId, "mem-dig-1", 0),
    ]);

    const recipients = await repo.listTeamRecipients(teamId);
    expect(recipients).toEqual([
      { membershipId: "ms-dig-1", memberId: "mem-dig-1", telegramUserId: 7001 },
    ]);

    expect(await repo.claimDailyDelivery(teamId, 7001, "2026-05-01", 1000)).toBe(true);
    expect(await repo.claimDailyDelivery(teamId, 7001, "2026-05-01", 2000)).toBe(false);
    expect(await repo.claimDailyDelivery(teamId, 7001, "2026-05-02", 3000)).toBe(true);
  });
});
