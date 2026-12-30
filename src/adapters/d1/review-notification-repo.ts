import type {
  PendingReviewNotification,
  ReviewNotificationState,
} from "../../domain/entities";
import type { RepoFullName } from "../../domain/github";
import { asTeamId } from "../../domain/ids";
import type { TeamId } from "../../domain/ids";
import type {
  GithubReviewerResolver,
  ReviewNotificationRepo,
  UpsertPendingReviewInput,
} from "../../domain/ports";
import { fromBlob } from "./blob";

interface ReviewNotificationRow {
  team_id: string;
  repo: string;
  pr_number: number;
  head_sha: string;
  reviewer_login: string;
  pr_title: string;
  pr_url: string;
  is_draft: number;
  state: ReviewNotificationState;
  requested_at: number;
  last_notified_at: number | null;
  updated_at: number;
}

function rowToEntity(row: ReviewNotificationRow): PendingReviewNotification {
  return {
    teamId: asTeamId(row.team_id),
    repo: row.repo as RepoFullName,
    prNumber: row.pr_number,
    headSha: row.head_sha,
    reviewerLogin: row.reviewer_login,
    prTitle: row.pr_title,
    prUrl: row.pr_url,
    isDraft: row.is_draft === 1,
    state: row.state,
    requestedAt: row.requested_at,
    lastNotifiedAt: row.last_notified_at,
    updatedAt: row.updated_at,
  };
}

function normalizeLogin(raw: string): string {
  return raw.trim().replace(/^@/, "").toLowerCase();
}

export function createD1ReviewNotificationRepo(
  db: D1Database,
): ReviewNotificationRepo {
  return {
    async upsertPending(
      teamId: TeamId,
      input: UpsertPendingReviewInput,
    ): Promise<void> {
      const reviewerLogin = normalizeLogin(input.reviewerLogin);
      await db
        .prepare(
          `INSERT INTO github_review_notifications
            (team_id, repo, pr_number, head_sha, reviewer_login, pr_title, pr_url, is_draft, state, requested_at, last_notified_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
           ON CONFLICT (team_id, repo, pr_number, reviewer_login)
           DO UPDATE SET
             head_sha = excluded.head_sha,
             pr_title = excluded.pr_title,
             pr_url = excluded.pr_url,
             is_draft = excluded.is_draft,
             state = 'pending',
             requested_at = excluded.requested_at,
             last_notified_at = excluded.last_notified_at,
             updated_at = excluded.updated_at`,
        )
        .bind(
          teamId,
          input.repo,
          input.prNumber,
          input.headSha,
          reviewerLogin,
          input.prTitle,
          input.prUrl,
          input.isDraft ? 1 : 0,
          input.requestedAt,
          input.lastNotifiedAt,
          input.updatedAt,
        )
        .run();
    },

    async updateHeadSha(
      teamId: TeamId,
      repo: RepoFullName,
      prNumber: number,
      headSha: string,
      updatedAt: number,
      meta?: { prTitle?: string; prUrl?: string },
    ): Promise<void> {
      if (meta?.prTitle !== undefined && meta?.prUrl !== undefined) {
        await db
          .prepare(
            `UPDATE github_review_notifications
             SET head_sha = ?, pr_title = ?, pr_url = ?, updated_at = ?
             WHERE team_id = ? AND repo = ? AND pr_number = ? AND state = 'pending'`,
          )
          .bind(headSha, meta.prTitle, meta.prUrl, updatedAt, teamId, repo, prNumber)
          .run();
        return;
      }
      await db
        .prepare(
          `UPDATE github_review_notifications
           SET head_sha = ?, updated_at = ?
           WHERE team_id = ? AND repo = ? AND pr_number = ? AND state = 'pending'`,
        )
        .bind(headSha, updatedAt, teamId, repo, prNumber)
        .run();
    },

    async updateDraftStatus(
      teamId: TeamId,
      repo: RepoFullName,
      prNumber: number,
      isDraft: boolean,
      updatedAt: number,
      meta?: { headSha?: string; prTitle?: string; prUrl?: string },
    ): Promise<void> {
      const draftFlag = isDraft ? 1 : 0;
      await db
        .prepare(
          `UPDATE github_review_notifications
           SET is_draft = ?,
               requested_at = CASE WHEN ? = 0 AND is_draft = 1 THEN ? ELSE requested_at END,
               last_notified_at = CASE WHEN ? = 0 AND is_draft = 1 AND last_notified_at IS NOT NULL THEN ? ELSE last_notified_at END,
               head_sha = COALESCE(?, head_sha),
               pr_title = COALESCE(?, pr_title),
               pr_url = COALESCE(?, pr_url),
               updated_at = ?
           WHERE team_id = ? AND repo = ? AND pr_number = ? AND state = 'pending'`,
        )
        .bind(
          draftFlag,
          draftFlag,
          updatedAt,
          draftFlag,
          updatedAt,
          meta?.headSha ?? null,
          meta?.prTitle ?? null,
          meta?.prUrl ?? null,
          updatedAt,
          teamId,
          repo,
          prNumber,
        )
        .run();
    },

    async listPendingByPr(
      teamId: TeamId,
      repo: RepoFullName,
      prNumber: number,
    ): Promise<PendingReviewNotification[]> {
      const rows = await db
        .prepare(
          `SELECT * FROM github_review_notifications
           WHERE team_id = ? AND repo = ? AND pr_number = ? AND state = 'pending'
           ORDER BY requested_at ASC, reviewer_login ASC`,
        )
        .bind(teamId, repo, prNumber)
        .all<ReviewNotificationRow>();
      return rows.results.map(rowToEntity);
    },

    async markReviewerResolved(
      teamId: TeamId,
      repo: RepoFullName,
      prNumber: number,
      reviewerLogin: string,
      updatedAt: number,
    ): Promise<void> {
      await db
        .prepare(
          `UPDATE github_review_notifications
           SET state = 'resolved', updated_at = ?
           WHERE team_id = ? AND repo = ? AND pr_number = ? AND reviewer_login = ?
             AND state IN ('pending', 'closed')`,
        )
        .bind(updatedAt, teamId, repo, prNumber, normalizeLogin(reviewerLogin))
        .run();
    },

    async markPrClosed(
      teamId: TeamId,
      repo: RepoFullName,
      prNumber: number,
      updatedAt: number,
    ): Promise<void> {
      await db
        .prepare(
          `UPDATE github_review_notifications
           SET state = 'closed', updated_at = ?
           WHERE team_id = ? AND repo = ? AND pr_number = ? AND state = 'pending'`,
        )
        .bind(updatedAt, teamId, repo, prNumber)
        .run();
    },

    async reopenPr(
      teamId: TeamId,
      repo: RepoFullName,
      prNumber: number,
      isDraft: boolean,
      requestedAt: number,
      updatedAt: number,
      meta?: { headSha?: string; prTitle?: string; prUrl?: string },
    ): Promise<void> {
      await db
        .prepare(
          `UPDATE github_review_notifications
           SET state = 'pending',
               is_draft = ?,
               head_sha = COALESCE(?, head_sha),
               pr_title = COALESCE(?, pr_title),
               pr_url = COALESCE(?, pr_url),
               requested_at = ?,
               updated_at = ?
           WHERE team_id = ? AND repo = ? AND pr_number = ? AND state = 'closed'`,
        )
        .bind(
          isDraft ? 1 : 0,
          meta?.headSha ?? null,
          meta?.prTitle ?? null,
          meta?.prUrl ?? null,
          requestedAt,
          updatedAt,
          teamId,
          repo,
          prNumber,
        )
        .run();
    },

    async markRepoClosed(
      teamId: TeamId,
      repo: RepoFullName,
      updatedAt: number,
    ): Promise<void> {
      await db
        .prepare(
          `UPDATE github_review_notifications
           SET state = 'closed', updated_at = ?
           WHERE team_id = ? AND repo = ? AND state = 'pending'`,
        )
        .bind(updatedAt, teamId, repo)
        .run();
    },

    async markNotified(
      teamId: TeamId,
      repo: RepoFullName,
      prNumber: number,
      reviewerLogin: string,
      notifiedAt: number,
    ): Promise<void> {
      await db
        .prepare(
          `UPDATE github_review_notifications
           SET last_notified_at = ?, updated_at = ?
           WHERE team_id = ? AND repo = ? AND pr_number = ? AND reviewer_login = ?`,
        )
        .bind(notifiedAt, notifiedAt, teamId, repo, prNumber, normalizeLogin(reviewerLogin))
        .run();
    },

    async listStalePending(
      now: number,
      staleAfterMs: number,
      cooldownMs: number,
    ): Promise<PendingReviewNotification[]> {
      const requestedBefore = now - staleAfterMs;
      const notifiedBefore = now - cooldownMs;
      const rows = await db
        .prepare(
          `SELECT grn.*
           FROM github_review_notifications grn
           INNER JOIN repo_topic_links rtl
             ON rtl.team_id = grn.team_id AND rtl.repo_full_name = grn.repo
           WHERE grn.state = 'pending'
             AND grn.is_draft = 0
             AND grn.requested_at <= ?
             AND (grn.last_notified_at IS NULL OR grn.last_notified_at <= ?)
           ORDER BY grn.requested_at ASC, grn.reviewer_login ASC`,
        )
        .bind(requestedBefore, notifiedBefore)
        .all<ReviewNotificationRow>();
      return rows.results.map(rowToEntity);
    },
  };
}

interface GithubUsernameMemberRow {
  telegram_user_id: number;
  value: ArrayBuffer;
}

export function createD1GithubReviewerResolver(
  db: D1Database,
): GithubReviewerResolver {
  return {
    async findTelegramUserIdByGithubLogin(
      teamId: TeamId,
      githubLogin: string,
    ): Promise<number | null> {
      const target = normalizeLogin(githubLogin);
      if (!target) return null;

      const rows = await db
        .prepare(
          `SELECT m.telegram_user_id, pf.value
           FROM profile_fields pf
           INNER JOIN memberships ms
             ON ms.team_id = pf.team_id AND ms.id = pf.membership_id
           INNER JOIN members m
             ON m.id = ms.member_id
           WHERE pf.team_id = ?
             AND pf.field = 'github_username'
             AND pf.key_version IS NULL`,
        )
        .bind(teamId)
        .all<GithubUsernameMemberRow>();

      const decoder = new TextDecoder();
      for (const row of rows.results) {
        const bytes = fromBlob(row.value);
        if (!bytes) continue;
        const stored = normalizeLogin(decoder.decode(bytes));
        if (stored === target) {
          return row.telegram_user_id;
        }
      }
      return null;
    },
  };
}
