import { formatTrackerNotice, type TrackerEvent } from "../clickup";
import {
  AlertSendFailedError,
  NotFoundError,
  TrackerNotConnectedError,
  TrackerRateLimitedError,
  TrackerUnavailableError,
  type AlertSendFailureClass,
} from "../errors";
import type {
  AlertSender,
  Clock,
  TeamRepo,
  TrackerSettingsRepo,
  TrackerWebhook,
  TrackerWebhookRepo,
  TrackerWebhooks,
} from "../ports";

export interface AnnounceTrackerEventDeps {
  tracker: TrackerWebhooks;
  trackerWebhookRepo: TrackerWebhookRepo;
  trackerSettingsRepo: TrackerSettingsRepo;
  teamRepo: TeamRepo;
  alertSender: AlertSender;
  clock: Clock;
}

export type AnnounceTrackerEventResult =
  | { kind: "handled"; announced: number }
  | { kind: "ignored"; reason: "other-list" }
  | { kind: "send-failed"; failureClass: AlertSendFailureClass };

// The webhook must already be authenticated. A task is read and announced only
// while its list is still the team's default list.
export async function announceTrackerEvent(
  webhook: TrackerWebhook,
  event: TrackerEvent,
  deps: AnnounceTrackerEventDeps,
): Promise<AnnounceTrackerEventResult> {
  if (event.changes.length === 0) return { kind: "handled", announced: 0 };

  const settings = await deps.trackerSettingsRepo.get(webhook.teamId);
  if (settings?.listId !== webhook.listId) return { kind: "ignored", reason: "other-list" };

  // Without the admin's connection the notice still goes out, with no name.
  let task: { name: string | null; url: string } = {
    name: null,
    url: `https://app.clickup.com/t/${event.taskId}`,
  };
  try {
    const read = await deps.tracker.getTask(webhook.adminTelegramUserId, event.taskId);
    if (read.listId !== webhook.listId) return { kind: "ignored", reason: "other-list" };
    task = read;
  } catch (err) {
    const expected =
      err instanceof TrackerNotConnectedError ||
      err instanceof TrackerRateLimitedError ||
      err instanceof TrackerUnavailableError;
    if (!expected) throw err;
  }

  const team = await deps.teamRepo.get(webhook.teamId);
  if (!team) throw new NotFoundError("Team not found for a webhook");

  let announced = 0;
  for (const change of event.changes) {
    // Claimed before sending: a redelivery never announces twice.
    if (!(await deps.trackerWebhookRepo.claimEvent(webhook.webhookId, change.historyItemId, deps.clock.now()))) {
      continue;
    }
    try {
      await deps.alertSender.send(team.chatId, webhook.threadId, formatTrackerNotice(change, task));
    } catch (err) {
      if (err instanceof AlertSendFailedError) return { kind: "send-failed", failureClass: err.failureClass };
      throw err;
    }
    announced += 1;
  }
  return { kind: "handled", announced };
}
