import { PublishFailedError } from "../errors";
import type {
  ChatPublisher,
  DigestSettingsRepo,
  Logger,
} from "../ports";
import {
  hasPendingItems,
  listMyPending,
  type ListMyPendingDeps,
  type MyPendingResult,
} from "./list-my-pending";

export interface RunDailyDigestDeps extends ListMyPendingDeps {
  digestSettingsRepo: DigestSettingsRepo;
  chatPublisher: ChatPublisher;
  logger: Logger;
  formatDigest: (result: MyPendingResult) => string;
}

export interface DailyDigestSummary {
  teamsChecked: number;
  sent: number;
  skippedOptOut: number;
  skippedEmpty: number;
  skippedAlreadySent: number;
  failed: number;
}

// Runs once per scheduled UTC hour. Finds teams configured for that UTC hour,
// skips opted-out members and members with no pending items, enforces once-per-
// UTC-day idempotency, and sends a personal DM digest to each eligible member.
export async function runDailyDigest(
  input: { nowMs: number },
  deps: RunDailyDigestDeps,
): Promise<DailyDigestSummary> {
  const nowDate = new Date(input.nowMs);
  const hourUtc = nowDate.getUTCHours();
  const utcDay = nowDate.toISOString().slice(0, 10);

  const summary: DailyDigestSummary = {
    teamsChecked: 0,
    sent: 0,
    skippedOptOut: 0,
    skippedEmpty: 0,
    skippedAlreadySent: 0,
    failed: 0,
  };

  const teams = await deps.digestSettingsRepo.listEnabledTeamsForHour(hourUtc);
  summary.teamsChecked = teams.length;

  for (const team of teams) {
    const [recipients, optedOutIds] = await Promise.all([
      deps.digestSettingsRepo.listTeamRecipients(team.teamId),
      deps.digestSettingsRepo.listOptedOutUserIds(team.teamId),
    ]);

    for (const recipient of recipients) {
      if (optedOutIds.has(recipient.telegramUserId)) {
        summary.skippedOptOut += 1;
        continue;
      }

      let pending: MyPendingResult;
      try {
        pending = await listMyPending(
          { teamId: team.teamId, telegramUserId: recipient.telegramUserId },
          deps,
        );
      } catch (err) {
        summary.failed += 1;
        deps.logger.log({
          event: "daily-digest-fetch",
          teamId: team.teamId,
          membershipId: recipient.membershipId,
          outcome: "error",
          errorCode: err instanceof Error ? err.name : "UnknownError",
        });
        continue;
      }

      if (!hasPendingItems(pending)) {
        summary.skippedEmpty += 1;
        continue;
      }

      const claimed = await deps.digestSettingsRepo.claimDailyDelivery(
        team.teamId,
        recipient.telegramUserId,
        utcDay,
        input.nowMs,
      );
      if (!claimed) {
        summary.skippedAlreadySent += 1;
        continue;
      }

      try {
        await deps.chatPublisher.post(
          recipient.telegramUserId,
          null,
          deps.formatDigest(pending),
        );
        summary.sent += 1;
      } catch (err) {
        summary.failed += 1;
        deps.logger.log({
          event: "daily-digest-send",
          teamId: team.teamId,
          membershipId: recipient.membershipId,
          outcome: "error",
          errorCode: err instanceof Error ? err.name : "UnknownError",
          ...(err instanceof PublishFailedError ? { reason: err.failureClass } : {}),
        });
      }
    }
  }

  return summary;
}
