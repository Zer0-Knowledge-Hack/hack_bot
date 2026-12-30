import { PublishFailedError } from "../errors";
import type { PublishFailureClass } from "../errors";
import {
  formatReviewRequestedDm,
  formatStaleReviewReminderDm,
} from "../github";
import type { GithubEvent, RepoFullName } from "../github";
import type { TeamId } from "../ids";
import type {
  ChatPublisher,
  Clock,
  GithubReviewerResolver,
  GithubReviewStateSource,
  Logger,
  ReviewNotificationRepo,
} from "../ports";

export const STALE_REVIEW_THRESHOLD_MS = 24 * 60 * 60 * 1000;
export const STALE_REVIEW_COOLDOWN_MS = 24 * 60 * 60 * 1000;
// Ends reminders for a request whose closing event never matched its row.
export const STALE_REVIEW_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export interface NotifyPendingReviewsDeps {
  reviewNotificationRepo: ReviewNotificationRepo;
  githubReviewerResolver: GithubReviewerResolver;
  chatPublisher: ChatPublisher;
  clock: Clock;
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

// The DMs still to send once the tracking state is written.
export type DeliverReviewDms = () => Promise<NotifyPendingReviewsResult>;

const done =
  (result: NotifyPendingReviewsResult): DeliverReviewDms =>
  async () =>
    result;

interface ReviewDm {
  teamId: TeamId;
  repo: RepoFullName;
  prNumber: number;
  reviewerLogin: string;
  telegramUserId: number;
  text: string;
}

// A rejected DM (e.g. a blocked bot) starts the cooldown like a delivered one,
// so it is not retried on every run. The error still reaches the caller.
async function sendReviewDm(
  dm: ReviewDm,
  now: number,
  deps: Pick<NotifyPendingReviewsDeps, "chatPublisher" | "reviewNotificationRepo">,
): Promise<void> {
  const markNotified = () =>
    deps.reviewNotificationRepo.markNotified(
      dm.teamId,
      dm.repo,
      dm.prNumber,
      dm.reviewerLogin,
      now,
    );
  try {
    await deps.chatPublisher.post(dm.telegramUserId, null, dm.text);
  } catch (err) {
    if (err instanceof PublishFailedError && err.failureClass === "rejected") {
      await markNotified();
    }
    throw err;
  }
  await markNotified();
}

// Sends the first DM to every pending reviewer of a PR who has not had one.
async function deliverUnnotified(
  teamId: TeamId,
  event: GithubEvent,
  now: number,
  deps: NotifyPendingReviewsDeps,
): Promise<NotifyPendingReviewsResult> {
  const pending = await deps.reviewNotificationRepo.listPendingByPr(
    teamId,
    event.repo,
    event.number,
  );
  let notifiedCount = 0;
  let lastFailureClass: PublishFailureClass | null = null;

  for (const row of pending.filter((r) => r.lastNotifiedAt === null)) {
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
      await sendReviewDm(
        {
          teamId,
          repo: event.repo,
          prNumber: event.number,
          reviewerLogin: row.reviewerLogin,
          telegramUserId,
          text,
        },
        now,
        deps,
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

export async function notifyPendingReviews(
  teamId: TeamId,
  event: GithubEvent,
  deps: NotifyPendingReviewsDeps,
): Promise<NotifyPendingReviewsResult> {
  const deliver = await prepareReviewNotification(teamId, event, deps);
  return deliver();
}

// Writes the tracking state and returns the delivery, so the webhook can post
// the topic alert before a slow DM.
export async function prepareReviewNotification(
  teamId: TeamId,
  event: GithubEvent,
  deps: NotifyPendingReviewsDeps,
): Promise<DeliverReviewDms> {
  const now = deps.clock.now();

  if (event.kind === "pull_request_review") {
    if (event.action !== "submitted" || !event.reviewer) {
      return done({ kind: "ignored" });
    }
    const reviewerLogin = normalizeLogin(event.reviewer);
    if (!reviewerLogin) {
      return done({ kind: "ignored" });
    }
    await deps.reviewNotificationRepo.markReviewerResolved(
      teamId,
      event.repo,
      event.number,
      reviewerLogin,
      now,
    );
    return done({ kind: "resolved" });
  }

  if (event.kind !== "pull_request") {
    return done({ kind: "ignored" });
  }

  if (event.action === "review_requested") {
    if (!event.reviewer || event.reviewerIsTeam) {
      return done({ kind: "ignored" });
    }
    const reviewerLogin = normalizeLogin(event.reviewer);
    if (!reviewerLogin) {
      return done({ kind: "ignored" });
    }

    // A redelivered request must not send the DM again or restart the clock.
    const tracked = await deps.reviewNotificationRepo.listPendingByPr(
      teamId,
      event.repo,
      event.number,
    );
    const lastNotifiedAt = tracked.find(
      (row) => row.reviewerLogin === reviewerLogin,
    )?.lastNotifiedAt;
    if (lastNotifiedAt != null && now - lastNotifiedAt < STALE_REVIEW_COOLDOWN_MS) {
      return done({ kind: "updated" });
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
      return done({ kind: "tracked-draft" });
    }

    return async () => {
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
        await sendReviewDm(
          {
            teamId,
            repo: event.repo,
            prNumber: event.number,
            reviewerLogin,
            telegramUserId,
            text,
          },
          now,
          deps,
        );
      } catch (err) {
        if (err instanceof PublishFailedError) {
          return { kind: "send-failed", failureClass: err.failureClass };
        }
        throw err;
      }
      return { kind: "notified", count: 1 };
    };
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
    return done({ kind: "updated" });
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
    return done({ kind: "updated" });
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

    return () => deliverUnnotified(teamId, event, now, deps);
  }

  if (event.action === "review_request_removed") {
    if (!event.reviewer || event.reviewerIsTeam) {
      return done({ kind: "ignored" });
    }
    const reviewerLogin = normalizeLogin(event.reviewer);
    if (!reviewerLogin) {
      return done({ kind: "ignored" });
    }
    await deps.reviewNotificationRepo.markReviewerResolved(
      teamId,
      event.repo,
      event.number,
      reviewerLogin,
      now,
    );
    return done({ kind: "resolved" });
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
    // A request made on a draft has had no DM yet.
    return event.draft === true
      ? done({ kind: "updated" })
      : () => deliverUnnotified(teamId, event, now, deps);
  }

  if (event.action === "closed" || event.action === "merged") {
    await deps.reviewNotificationRepo.markPrClosed(
      teamId,
      event.repo,
      event.number,
      now,
    );
    return done({ kind: "closed" });
  }

  return done({ kind: "ignored" });
}

export interface RemindStaleReviewsDeps {
  reviewNotificationRepo: ReviewNotificationRepo;
  githubReviewerResolver: GithubReviewerResolver;
  chatPublisher: ChatPublisher;
  clock: Clock;
  logger: Logger;
  // Confirms on GitHub that a review is still wanted. Without a GitHub App the
  // reminders rely on the tracked webhook events alone.
  reviewStateSource?: GithubReviewStateSource;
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

  const staleRows = (
    await deps.reviewNotificationRepo.listStalePending(now, staleAfterMs, cooldownMs)
  ).filter((row) => now - row.requestedAt <= STALE_REVIEW_MAX_AGE_MS);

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

      if (deps.reviewStateSource) {
        // A failed lookup throws: the row is skipped and retried next run.
        const state = await deps.reviewStateSource.getReviewState(row.repo, row.prNumber);
        if (!state.open) {
          await deps.reviewNotificationRepo.markPrClosed(row.teamId, row.repo, row.prNumber, now);
          continue;
        }
        if (!state.reviewers.includes(row.reviewerLogin)) {
          await deps.reviewNotificationRepo.markReviewerResolved(
            row.teamId,
            row.repo,
            row.prNumber,
            row.reviewerLogin,
            now,
          );
          continue;
        }
        if (state.draft) {
          await deps.reviewNotificationRepo.updateDraftStatus(
            row.teamId,
            row.repo,
            row.prNumber,
            true,
            now,
          );
          continue;
        }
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

      await sendReviewDm(
        {
          teamId: row.teamId,
          repo: row.repo,
          prNumber: row.prNumber,
          reviewerLogin: row.reviewerLogin,
          telegramUserId,
          text,
        },
        now,
        deps,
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
