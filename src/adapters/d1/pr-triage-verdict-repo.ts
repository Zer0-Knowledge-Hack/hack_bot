// D1 storage for on-demand PR triage verdicts (Phase 3).

import type {
  PrTriageVerdict,
  PrTriageVerdictKind,
  PrTriageVerdictStatus,
} from "../../domain/entities";
import type { RepoFullName } from "../../domain/github";
import type { TeamId } from "../../domain/ids";
import type { PrTriageVerdictRepo } from "../../domain/ports";

interface VerdictRow {
  id: string;
  team_id: string;
  repo: string;
  pr_number: number;
  head_sha: string;
  telegram_user_id: number;
  status: PrTriageVerdictStatus;
  verdict: PrTriageVerdictKind;
  summary: string;
  drafted_comment: string;
  pending_edit: number;
  dm_message_id: number | null;
  expires_at: number;
  created_at: number;
  updated_at: number;
}

function toEntity(row: VerdictRow): PrTriageVerdict {
  return {
    id: row.id,
    teamId: row.team_id as TeamId,
    repo: row.repo as RepoFullName,
    prNumber: row.pr_number,
    headSha: row.head_sha,
    telegramUserId: row.telegram_user_id,
    status: row.status,
    verdict: row.verdict,
    summary: row.summary,
    draftedComment: row.drafted_comment,
    pendingEdit: row.pending_edit === 1,
    dmMessageId: row.dm_message_id,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const PENDING_EDIT_WINDOW_MS = 15 * 60_000;

export function createD1PrTriageVerdictRepo(db: D1Database): PrTriageVerdictRepo {
  return {
    async create(v: PrTriageVerdict): Promise<void> {
      await db
        .prepare(
          `INSERT INTO pr_triage_verdicts
             (id, team_id, repo, pr_number, head_sha, telegram_user_id,
              status, verdict, summary, drafted_comment, pending_edit,
              dm_message_id, expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          v.id,
          v.teamId,
          v.repo.toLowerCase(),
          v.prNumber,
          v.headSha,
          v.telegramUserId,
          v.status,
          v.verdict,
          v.summary,
          v.draftedComment,
          v.pendingEdit ? 1 : 0,
          v.dmMessageId,
          v.expiresAt,
          v.createdAt,
          v.updatedAt,
        )
        .run();
    },

    async findById(id: string): Promise<PrTriageVerdict | null> {
      const row = await db
        .prepare("SELECT * FROM pr_triage_verdicts WHERE id = ?")
        .bind(id)
        .first<VerdictRow>();
      return row ? toEntity(row) : null;
    },

    async findPendingEditForUser(
      telegramUserId: number,
      now: number,
    ): Promise<PrTriageVerdict | null> {
      const editCutoff = now - PENDING_EDIT_WINDOW_MS;
      const row = await db
        .prepare(
          `SELECT * FROM pr_triage_verdicts
           WHERE telegram_user_id = ?
             AND pending_edit = 1
             AND status = 'active'
             AND expires_at > ?
             AND updated_at > ?
           ORDER BY updated_at DESC
           LIMIT 1`,
        )
        .bind(telegramUserId, now, editCutoff)
        .first<VerdictRow>();
      return row ? toEntity(row) : null;
    },

    async voidActiveForPr(
      teamId: TeamId,
      repo: RepoFullName,
      prNumber: number,
      now: number,
    ): Promise<number> {
      const res = await db
        .prepare(
          `UPDATE pr_triage_verdicts
           SET status = 'voided', pending_edit = 0, updated_at = ?
           WHERE team_id = ? AND repo = ? AND pr_number = ? AND status IN ('active', 'submitting')`,
        )
        .bind(now, teamId, repo.toLowerCase(), prNumber)
        .run();
      return res.meta.changes ?? 0;
    },

    async markVoided(id: string, now: number): Promise<void> {
      await db
        .prepare(
          `UPDATE pr_triage_verdicts
           SET status = 'voided', pending_edit = 0, updated_at = ?
           WHERE id = ? AND status IN ('active', 'submitting')`,
        )
        .bind(now, id)
        .run();
    },

    async claimSubmitting(
      id: string,
      telegramUserId: number,
      now: number,
    ): Promise<boolean> {
      const res = await db
        .prepare(
          `UPDATE pr_triage_verdicts
           SET status = 'submitting', pending_edit = 0, updated_at = ?
           WHERE id = ? AND telegram_user_id = ? AND status = 'active' AND expires_at > ?`,
        )
        .bind(now, id, telegramUserId, now)
        .run();
      return res.meta.changes === 1;
    },

    async releaseSubmitting(
      id: string,
      telegramUserId: number,
      now: number,
    ): Promise<void> {
      await db
        .prepare(
          `UPDATE pr_triage_verdicts
           SET status = 'active', updated_at = ?
           WHERE id = ? AND telegram_user_id = ? AND status = 'submitting'`,
        )
        .bind(now, id, telegramUserId)
        .run();
    },

    async markPendingEdit(
      id: string,
      telegramUserId: number,
      pending: boolean,
      now: number,
    ): Promise<boolean> {
      if (pending) {
        await db
          .prepare(
            `UPDATE pr_triage_verdicts
             SET pending_edit = 0, updated_at = ?
             WHERE telegram_user_id = ? AND pending_edit = 1 AND id != ?`,
          )
          .bind(now, telegramUserId, id)
          .run();
      }
      const res = await db
        .prepare(
          `UPDATE pr_triage_verdicts
           SET pending_edit = ?, updated_at = ?
           WHERE id = ? AND telegram_user_id = ? AND status = 'active' AND expires_at > ?`,
        )
        .bind(pending ? 1 : 0, now, id, telegramUserId, now)
        .run();
      return res.meta.changes === 1;
    },

    async clearPendingEditForUser(
      telegramUserId: number,
      now: number,
    ): Promise<boolean> {
      const res = await db
        .prepare(
          `UPDATE pr_triage_verdicts
           SET pending_edit = 0, updated_at = ?
           WHERE telegram_user_id = ? AND pending_edit = 1 AND status = 'active'`,
        )
        .bind(now, telegramUserId)
        .run();
      return (res.meta.changes ?? 0) > 0;
    },

    async updateDraftComment(
      id: string,
      telegramUserId: number,
      draftedComment: string,
      now: number,
    ): Promise<boolean> {
      const res = await db
        .prepare(
          `UPDATE pr_triage_verdicts
           SET drafted_comment = ?, pending_edit = 0, updated_at = ?
           WHERE id = ? AND telegram_user_id = ? AND status = 'active' AND expires_at > ?`,
        )
        .bind(draftedComment, now, id, telegramUserId, now)
        .run();
      return res.meta.changes === 1;
    },

    async markSubmitted(
      id: string,
      telegramUserId: number,
      now: number,
    ): Promise<boolean> {
      const res = await db
        .prepare(
          `UPDATE pr_triage_verdicts
           SET status = 'submitted', pending_edit = 0, updated_at = ?
           WHERE id = ? AND telegram_user_id = ? AND status IN ('submitting', 'active')`,
        )
        .bind(now, id, telegramUserId)
        .run();
      return res.meta.changes === 1;
    },

    async setDmMessageId(id: string, dmMessageId: number): Promise<void> {
      await db
        .prepare("UPDATE pr_triage_verdicts SET dm_message_id = ? WHERE id = ?")
        .bind(dmMessageId, id)
        .run();
    },
  };
}
