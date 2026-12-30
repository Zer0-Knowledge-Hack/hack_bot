import { PublishFailedError } from "../errors";
import type { PublishFailureClass } from "../errors";
import {
  formatReviewRequestedDm,
  formatStaleReviewReminderDm,
} from "../github";
import type { GithubEvent } from "../github";
import type { TeamId } from "../ids";
import type {
  ChatPublisher,
  Clock,
  GithubReviewerResolver,
  Logger,
  PrTriageVerdictRepo,
  ReviewNotificationRepo,
} from "../ports";

export const STALE_REVIEW_THRESHOLD_MS = 24 * 60 * 60 * 1000;
export const STALE_REVIEW_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export interface NotifyPendingReviewsDeps {
  reviewNotificationRepo: ReviewNotificationRepo;
  githubReviewerResolver: GithubReviewerResolver;
  chatPublisher: ChatPublisher;
  clock: Clock;
  prTriageVerdictRepo?: PrTriageVerdictRepo;
}

export type NotifyPendingReviewsResult =
  | { kind: "ignored" }
  | { kind: "tracked-draft" }
  | { kind: "unmapped-reviewer" }
  | { kind: "notified"; count: number }
  | { kind: "updated" }
  | { kind: "resolved" }
  | { kind: "closed" }
  | { kind: "send-failed"; failureClass: PublishFailureClass };

function normalizeLogin(raw: string): string {
  return raw.trim().replace(/^@/, "").toLowerCase();
}

export async function notifyPendingReviews(
  teamId: TeamId,
  event: GithubEvent,
  deps: NotifyPendingReviewsDeps,
): Promise<NotifyPendingReviewsResult> {
  const now = deps.clock.now();

  if (event.kind === "pull_request_review") {
    if (event.action !== "submitted" || !event.reviewer) {
      return { kind: "ignored" };
    }
    const reviewerLogin = normalizeLogin(event.reviewer);
    if (!reviewerLogin) {
      return { kind: "ignored" };
    }
    await deps.reviewNotificationRepo.markReviewerResolved(
      teamId,
      event.repo,
      event.number,
      reviewerLogin,
      now,
    );
    return { kind: "resolved" };
  }

  if (event.kind !== "pull_request") {
    return { kind: "ignored" };
  }

  if (event.action === "review_requested") {
    if (!event.reviewer || event.reviewerIsTeam) {
      return { kind: "ignored" };
    }
    const reviewerLogin = normalizeLogin(event.reviewer);
    if (!reviewerLogin) {
      return { kind: "ignored" };
    }

    const isDraft = event.draft === true;
    await deps.reviewNotificationRepo.upsertPending(teamId, {
      repo: event.repo,
      prNumber: event.number,
      headSha: event.headSha ?? "",
      reviewerLogin,
      prTitle: event.title,
      prUrl: event.url,
      isDraft,
      requestedAt: now,
      lastNotifiedAt: null,
      updatedAt: now,
    });

    if (isDraft) {
      return { kind: "tracked-draft" };
    }

    const telegramUserId =
      await deps.githubReviewerResolver.findTelegramUserIdByGithubLogin(
        teamId,
        reviewerLogin,
      );
    if (telegramUserId === null) {
      return { kind: "unmapped-reviewer" };
    }

    const text = formatReviewRequestedDm({
      repo: event.repo,
      prNumber: event.number,
      title: event.title,
      url: event.url,
    });
    try {
      await deps.chatPublisher.post(telegramUserId, null, text, {
        analyzePr: { repo: event.repo, prNumber: event.number },
      });
    } catch (err) {
      if (err instanceof PublishFailedError) {
        return { kind: "send-failed", failureClass: err.failureClass };
      }
      throw err;
    }

    await deps.reviewNotificationRepo.markNotified(
      teamId,
      event.repo,
      event.number,
      reviewerLogin,
      now,
    );
    return { kind: "notified", count: 1 };
  }

  if (event.action === "synchronize") {
    await deps.reviewNotificationRepo.updateHeadSha(
      teamId,
      event.repo,
      event.number,
      event.headSha ?? "",
      now,
      { prTitle: event.title, prUrl: event.url },
    );
    if (deps.prTriageVerdictRepo) {
      await deps.prTriageVerdictRepo.voidActiveForPr(
        teamId,
        event.repo,
        event.number,
        now,
      );
    }
    return { kind: "updated" };
  }

  if (event.action === "converted_to_draft") {
    await deps.reviewNotificationRepo.updateDraftStatus(
      teamId,
      event.repo,
      event.number,
      true,
      now,
      {
        ...(event.headSha !== undefined ? { headSha: event.headSha } : {}),
        prTitle: event.title,
        prUrl: event.url,
      },
    );
    return { kind: "updated" };
  }

  if (event.action === "ready_for_review") {
    await deps.reviewNotificationRepo.updateDraftStatus(
      teamId,
      event.repo,
      event.number,
      false,
      now,
      {
        ...(event.headSha !== undefined ? { headSha: event.headSha } : {}),
        prTitle: event.title,
        prUrl: event.url,
      },
    );

    const pending = await deps.reviewNotificationRepo.listPendingByPr(
      teamId,
      event.repo,
      event.number,
    );
    const unnotified = pending.filter((row) => row.lastNotifiedAt === null);
    let notifiedCount = 0;
    let lastFailureClass: PublishFailureClass | null = null;

    for (const row of unnotified) {
      const telegramUserId =
        await deps.githubReviewerResolver.findTelegramUserIdByGithubLogin(
          teamId,
          row.reviewerLogin,
        );
      if (telegramUserId === null) continue;

      const text = formatReviewRequestedDm({
        repo: event.repo,
        prNumber: event.number,
        title: event.title || row.prTitle,
        url: event.url || row.prUrl,
      });
      try {
        await deps.chatPublisher.post(telegramUserId, null, text, {
          analyzePr: { repo: event.repo, prNumber: event.number },
        });
        await deps.reviewNotificationRepo.markNotified(
          teamId,
          event.repo,
          event.number,
          row.reviewerLogin,
          now,
        );
        notifiedCount += 1;
      } catch (err) {
        if (err instanceof PublishFailedError) {
          lastFailureClass = err.failureClass;
          continue;
        }
        throw err;
      }
    }

    if (notifiedCount > 0) {
      return { kind: "notified", count: notifiedCount };
    }
    if (lastFailureClass !== null) {
      return { kind: "send-failed", failureClass: lastFailureClass };
    }
    return { kind: "updated" };
  }

  if (event.action === "review_request_removed") {
    if (!event.reviewer || event.reviewerIsTeam) {
      return { kind: "ignored" };
    }
    const reviewerLogin = normalizeLogin(event.reviewer);
    if (!reviewerLogin) {
      return { kind: "ignored" };
    }
    await deps.reviewNotificationRepo.markReviewerResolved(
      teamId,
      event.repo,
      event.number,
      reviewerLogin,
      now,
    );
    return { kind: "resolved" };
  }

  if (event.action === "reopened") {
    await deps.reviewNotificationRepo.reopenPr(
      teamId,
      event.repo,
      event.number,
      event.draft === true,
      now,
      now,
      {
        ...(event.headSha !== undefined ? { headSha: event.headSha } : {}),
        prTitle: event.title,
        prUrl: event.url,
      },
    );
    return { kind: "updated" };
  }

  if (event.action === "closed" || event.action === "merged") {
    await deps.reviewNotificationRepo.markPrClosed(
      teamId,
      event.repo,
      event.number,
      now,
    );
    return { kind: "closed" };
  }

  return { kind: "ignored" };
}

export interface RemindStaleReviewsDeps {
  reviewNotificationRepo: ReviewNotificationRepo;
  githubReviewerResolver: GithubReviewerResolver;
  chatPublisher: ChatPublisher;
  clock: Clock;
  logger: Logger;
  staleAfterMs?: number;
  cooldownMs?: number;
}

export interface RemindStaleReviewsResult {
  checked: number;
  sent: number;
  skippedUnmapped: number;
  failed: number;
}

export async function remindStaleReviews(
  deps: RemindStaleReviewsDeps,
): Promise<RemindStaleReviewsResult> {
  const now = deps.clock.now();
  const staleAfterMs = deps.staleAfterMs ?? STALE_REVIEW_THRESHOLD_MS;
  const cooldownMs = deps.cooldownMs ?? STALE_REVIEW_COOLDOWN_MS;

  const staleRows = await deps.reviewNotificationRepo.listStalePending(
    now,
    staleAfterMs,
    cooldownMs,
  );

  let sent = 0;
  let skippedUnmapped = 0;
  let failed = 0;

  for (const row of staleRows) {
    try {
      const telegramUserId =
        await deps.githubReviewerResolver.findTelegramUserIdByGithubLogin(
          row.teamId,
          row.reviewerLogin,
        );
      if (telegramUserId === null) {
        skippedUnmapped += 1;
        continue;
      }

      const hoursOpen = Math.max(
        1,
        Math.floor((now - row.requestedAt) / (60 * 60 * 1000)),
      );
      const url = row.prUrl || `https://github.com/${row.repo}/pull/${row.prNumber}`;
      const title = row.prTitle || `#${row.prNumber}`;
      const text = formatStaleReviewReminderDm({
        repo: row.repo,
        prNumber: row.prNumber,
        title,
        url,
        hoursOpen,
      });

      await deps.chatPublisher.post(telegramUserId, null, text);
      await deps.reviewNotificationRepo.markNotified(
        row.teamId,
        row.repo,
        row.prNumber,
        row.reviewerLogin,
        now,
      );
      sent += 1;
    } catch (err) {
      if (err instanceof PublishFailedError) {
        deps.logger.log({
          event: "stale-review-reminder",
          teamId: row.teamId,
          outcome: "error",
          errorCode: "PublishFailed",
          reason: err.failureClass,
        });
      } else {
        deps.logger.log({
          event: "stale-review-reminder",
          teamId: row.teamId,
          outcome: "error",
          errorCode: err instanceof Error ? err.name : "UnknownError",
        });
      }
      failed += 1;
    }
  }

  return {
    checked: staleRows.length,
    sent,
    skippedUnmapped,
    failed,
  };
}
