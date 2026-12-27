import { formatTrackerNotice, type TrackerChange, type TrackerEvent } from "../clickup";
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
  Logger,
  TaskTracker,
  TeamRepo,
  TrackerIdentityRepo,
  TrackerSettingsRepo,
  TrackerWebhook,
  TrackerWebhookRepo,
  TrackerWebhooks,
} from "../ports";

export interface AnnounceTrackerEventDeps {
  tracker: TrackerWebhooks & Pick<TaskTracker, "currentUser">;
  trackerIdentityRepo: TrackerIdentityRepo;
  trackerWebhookRepo: TrackerWebhookRepo;
  trackerSettingsRepo: TrackerSettingsRepo;
  teamRepo: TeamRepo;
  alertSender: AlertSender;
  clock: Clock;
  logger: Logger;
  sleep(ms: number): Promise<void>;
  // Lets work finish after the answer to the webhook was sent.
  keepAlive(task: Promise<unknown>): void;
}

// ClickUp waits only a few seconds for the answer to a webhook.
const LOOKUP_DEADLINE_MS = 3_000;
const LOOKUP_RETRY_MS = 60 * 60 * 1000;

export type AnnounceTrackerEventResult =
  | { kind: "handled"; announced: number }
  | { kind: "ignored"; reason: "other-list" }
  | { kind: "send-failed"; failureClass: AlertSendFailureClass };

function isExpected(err: unknown): boolean {
  return (
    err instanceof TrackerNotConnectedError ||
    err instanceof TrackerRateLimitedError ||
    err instanceof TrackerUnavailableError
  );
}

// The Telegram user of each person to mention. A tracker user id not known yet
// is read with that member's own login. A mention is an extra, so a failure
// only leaves members unmentioned; a failed lookup is tried again later.
async function findTelegramIds(
  teamId: TrackerWebhook["teamId"],
  changes: TrackerChange[],
  deps: AnnounceTrackerEventDeps,
): Promise<Map<number, number>> {
  const wanted = changes.flatMap((change) => change.people ?? []).map((person) => person.id);
  if (wanted.length === 0) return new Map();
  const logFailure = (err: unknown) => {
    const errorCode = err instanceof Error ? err.name : "UnknownError";
    deps.logger.log({ event: "clickup-identity", outcome: "error", errorCode, teamId });
  };
  let connected: Awaited<ReturnType<TrackerIdentityRepo["listConnected"]>>;
  try {
    connected = await deps.trackerIdentityRepo.listConnected(teamId, deps.clock.now() - LOOKUP_RETRY_MS);
  } catch (err) {
    logFailure(err);
    return new Map();
  }
  const known = new Map<number, number>();
  for (const { telegramUserId, trackerUserId } of connected) {
    if (trackerUserId !== null) known.set(trackerUserId, telegramUserId);
  }
  if (wanted.every((id) => known.has(id))) return known;

  const deadline = deps.sleep(LOOKUP_DEADLINE_MS).then(() => null);
  const unknown = connected.filter((member) => member.trackerUserId === null);
  const lookups = Promise.all(unknown.map(({ telegramUserId }) => lookUp(telegramUserId)));
  deps.keepAlive(lookups);
  await Promise.race([lookups, deadline]);
  return known;

  async function lookUp(telegramUserId: number): Promise<void> {
    try {
      const { id } = await deps.tracker.currentUser(telegramUserId);
      await deps.trackerIdentityRepo.saveTrackerUserId(telegramUserId, id);
      known.set(id, telegramUserId);
    } catch (err) {
      logFailure(err);
      await deps.trackerIdentityRepo.markLookupFailed(telegramUserId, deps.clock.now()).catch(logFailure);
    }
  }
}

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
  let readable = false;
  try {
    const read = await deps.tracker.getTask(webhook.adminTelegramUserId, event.taskId);
    if (read.listId !== webhook.listId) return { kind: "ignored", reason: "other-list" };
    task = read;
    readable = true;
  } catch (err) {
    if (!isExpected(err)) throw err;
  }

  const team = await deps.teamRepo.get(webhook.teamId);
  if (!team) throw new NotFoundError("Team not found for a webhook");

  const telegramIds = await findTelegramIds(webhook.teamId, event.changes, deps);
  let announced = 0;
  for (const change of event.changes) {
    // Claimed before sending: a redelivery never announces twice.
    if (!(await deps.trackerWebhookRepo.claimEvent(webhook.webhookId, change.historyItemId, deps.clock.now()))) {
      continue;
    }
    try {
      // Without reading the task nothing confirms its list, so no comment text.
      const notice = formatTrackerNotice(change, task, { telegramIds, showComment: readable });
      await deps.alertSender.send(team.chatId, webhook.threadId, notice.text, notice.spans);
    } catch (err) {
      if (err instanceof AlertSendFailedError) return { kind: "send-failed", failureClass: err.failureClass };
      throw err;
    }
    announced += 1;
  }
  return { kind: "handled", announced };
}
