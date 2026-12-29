import { asMemberId, asMembershipId, asTeamId } from "../../domain/ids";
import type { TeamId } from "../../domain/ids";
import type {
  DigestSettingsRepo,
  TeamDigestSettings,
  TeamMemberRecipient,
} from "../../domain/ports";

interface TeamDigestSettingsRow {
  team_id: string;
  enabled: number;
  hour_utc: number;
  updated_at: number;
}

interface UserOptOutRow {
  opted_out: number;
}

interface OptedOutUserRow {
  telegram_user_id: number;
}

interface RecipientRow {
  membership_id: string;
  member_id: string;
  telegram_user_id: number;
}

function rowToSettings(row: TeamDigestSettingsRow): TeamDigestSettings {
  return {
    teamId: asTeamId(row.team_id),
    enabled: row.enabled === 1,
    hourUtc: row.hour_utc,
    updatedAt: row.updated_at,
  };
}

export function createD1DigestSettingsRepo(db: D1Database): DigestSettingsRepo {
  return {
    async getTeamSettings(teamId: TeamId): Promise<TeamDigestSettings | null> {
      const row = await db
        .prepare("SELECT team_id, enabled, hour_utc, updated_at FROM team_digest_settings WHERE team_id = ?")
        .bind(teamId)
        .first<TeamDigestSettingsRow>();
      return row ? rowToSettings(row) : null;
    },

    async upsertTeamSettings(settings: TeamDigestSettings): Promise<void> {
      await db
        .prepare(
          `INSERT INTO team_digest_settings (team_id, enabled, hour_utc, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (team_id) DO UPDATE SET
             enabled = excluded.enabled,
             hour_utc = excluded.hour_utc,
             updated_at = excluded.updated_at`,
        )
        .bind(settings.teamId, settings.enabled ? 1 : 0, settings.hourUtc, settings.updatedAt)
        .run();
    },

    async listEnabledTeamsForHour(hourUtc: number): Promise<TeamDigestSettings[]> {
      const rows = await db
        .prepare(
          "SELECT team_id, enabled, hour_utc, updated_at FROM team_digest_settings WHERE enabled = 1 AND hour_utc = ?",
        )
        .bind(hourUtc)
        .all<TeamDigestSettingsRow>();
      return rows.results.map(rowToSettings);
    },

    async isUserOptedOut(teamId: TeamId, telegramUserId: number): Promise<boolean> {
      const row = await db
        .prepare(
          "SELECT opted_out FROM user_digest_preferences WHERE team_id = ? AND telegram_user_id = ?",
        )
        .bind(teamId, telegramUserId)
        .first<UserOptOutRow>();
      return row?.opted_out === 1;
    },

    async setUserOptOut(
      teamId: TeamId,
      telegramUserId: number,
      optedOut: boolean,
      now: number,
    ): Promise<void> {
      await db
        .prepare(
          `INSERT INTO user_digest_preferences (team_id, telegram_user_id, opted_out, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (team_id, telegram_user_id) DO UPDATE SET
             opted_out = excluded.opted_out,
             updated_at = excluded.updated_at`,
        )
        .bind(teamId, telegramUserId, optedOut ? 1 : 0, now)
        .run();
    },

    async listOptedOutUserIds(teamId: TeamId): Promise<Set<number>> {
      const rows = await db
        .prepare(
          "SELECT telegram_user_id FROM user_digest_preferences WHERE team_id = ? AND opted_out = 1",
        )
        .bind(teamId)
        .all<OptedOutUserRow>();
      return new Set(rows.results.map((r) => r.telegram_user_id));
    },

    async listTeamRecipients(teamId: TeamId): Promise<TeamMemberRecipient[]> {
      const rows = await db
        .prepare(
          `SELECT ms.id AS membership_id, ms.member_id AS member_id, m.telegram_user_id AS telegram_user_id
           FROM memberships ms
           JOIN members m ON m.id = ms.member_id
           WHERE ms.team_id = ?`,
        )
        .bind(teamId)
        .all<RecipientRow>();
      return rows.results.map((r) => ({
        membershipId: asMembershipId(r.membership_id),
        memberId: asMemberId(r.member_id),
        telegramUserId: r.telegram_user_id,
      }));
    },

    async claimDailyDelivery(
      teamId: TeamId,
      telegramUserId: number,
      utcDay: string,
      now: number,
    ): Promise<boolean> {
      const result = await db
        .prepare(
          `INSERT OR IGNORE INTO digest_deliveries (team_id, telegram_user_id, utc_day, sent_at)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(teamId, telegramUserId, utcDay, now)
        .run();
      return (result.meta.changes ?? 0) === 1;
    },
  };
}
