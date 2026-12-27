import { formatTrackerNotice, type TrackerChange, type TrackerEvent, type TrackerNoticeTask } from "../clickup";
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
  FollowedEntry,
  TeamRepo,
  TrackerCache,
  TrackerFolder,
  TrackerIdentityRepo,
  TrackerSelectionRepo,
  TrackerSettingsRepo,
  TrackerWebhook,
  TrackerWebhookRepo,
  TrackerWebhooks,
} from "../ports";
import { cachedFolders } from "../tracker-cache";

export interface AnnounceTrackerEventDeps {
  tracker: TrackerWebhooks & Pick<TaskTracker, "currentUser" | "listFolders">;
  trackerSelectionRepo: TrackerSelectionRepo;
  trackerCache?: TrackerCache;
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
  | { kind: "ignored"; reason: "other-list" | "not-followed" | "unreadable" }
  // ClickUp could not answer for now: the event should be delivered again.
  | { kind: "retry" }
  | { kind: "send-failed"; failureClass: AlertSendFailureClass };

function isExpected(err: unknown): boolean {
  return (
    err instanceof TrackerNotConnectedError ||
    err instanceof TrackerRateLimitedError ||
    err instanceof TrackerUnavailableError
  );
}

// A failure that a later delivery may not meet, unlike a lost login or a task
// that cannot be found.
function isPassing(err: unknown): boolean {
  if (err instanceof TrackerRateLimitedError) return true;
  return err instanceof TrackerUnavailableError && /^(no-answer|(mcp|clickup)-(429|5\d\d))$/.test(err.reason ?? "");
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

interface Readable {
  changes: TrackerChange[];
  task: TrackerNoticeTask;
}

type Ignored = Extract<AnnounceTrackerEventResult, { kind: "ignored" }>;
type Skipped = Ignored | { kind: "retry" };

const ignored = (reason: Ignored["reason"]): Ignored => ({ kind: "ignored", reason });

const taskLink = (taskId: string) => `https://app.clickup.com/t/${taskId}`;

// An older setup: every event of one list, while it is the team's default list.
async function readFromList(
  webhook: TrackerWebhook,
  event: TrackerEvent,
  deps: AnnounceTrackerEventDeps,
): Promise<Readable | Ignored> {
  const settings = await deps.trackerSettingsRepo.get(webhook.teamId);
  if (settings?.listId !== webhook.listId) return ignored("other-list");

  // Without the admin's connection the notice still goes out, with no name.
  let task: TrackerNoticeTask = { name: null, location: settings.listName, url: taskLink(event.taskId) };
  try {
    const read = await deps.tracker.getTask(webhook.adminTelegramUserId, event.taskId);
    if (read.listId !== webhook.listId) return ignored("other-list");
    task = { ...task, name: read.name, url: read.url };
  } catch (err) {
    if (!isExpected(err)) throw err;
  }
  return { changes: event.changes, task };
}

const location = (folder: string | null, list: string) => (folder === null ? list : `${folder} / ${list}`);

// The folders of a space, read again when the cached ones do not hold the list:
// it may be new. One already known to be elsewhere is not read twice.
async function foldersWith(
  userId: number,
  spaceId: string,
  listId: string,
  deps: AnnounceTrackerEventDeps,
): Promise<TrackerFolder[]> {
  const holds = (folders: TrackerFolder[]) => folders.some((f) => f.lists.some((l) => l.id === listId));
  const elsewhere = `elsewhere:${userId}:${spaceId}:${listId}`;
  const known = await cachedFolders(deps.tracker, deps.trackerCache, userId, spaceId);
  if (holds(known) || deps.trackerCache?.get(elsewhere)) return known;
  const fresh = await cachedFolders(deps.tracker, deps.trackerCache, userId, spaceId, true);
  if (!holds(fresh)) deps.trackerCache?.set(elsewhere, true);
  return fresh;
}

// "folder / list" of a followed list, or null when it is not followed.
async function findFollowed(
  adminTelegramUserId: number,
  listId: string,
  entries: FollowedEntry[],
  deps: AnnounceTrackerEventDeps,
): Promise<string | null> {
  if (entries.some((e) => e.kind === "excluded" && e.id === listId)) return null;
  const list = entries.find((e) => e.kind === "list" && e.id === listId);
  if (list) return location(list.folderName, list.name);

  // A followed folder covers the lists it holds now, however new they are.
  const followed = entries.filter((e) => e.kind === "folder");
  // A space that cannot be read must not hide the folders of the others.
  let failed: { err: unknown } | null = null;
  for (const spaceId of new Set(followed.map((e) => e.parentId))) {
    if (spaceId === null) continue;
    try {
      const folders = await foldersWith(adminTelegramUserId, spaceId, listId, deps);
      for (const folder of folders) {
        if (!followed.some((e) => e.id === folder.id)) continue;
        const found = folder.lists.find((l) => l.id === listId);
        if (found) return location(folder.name, found.name);
      }
    } catch (err) {
      if (!isExpected(err)) throw err;
      // A passing failure wins: a later delivery may still find the list.
      if (!failed || isPassing(err)) failed = { err };
    }
  }
  if (failed) throw failed.err;
  return null;
}

// Only what the team selected. Nothing is kept of the rest, and without the
// admin's connection no task can be placed in a list, so it is dropped too.
async function readFromSelection(
  webhook: TrackerWebhook,
  event: TrackerEvent,
  deps: AnnounceTrackerEventDeps,
): Promise<Readable | Skipped> {
  const entries = await deps.trackerSelectionRepo.get(webhook.teamId, webhook.workspaceId);
  const changes = event.changes.filter((c) => entries.some((e) => e.kind === "event" && e.id === c.kind));
  if (changes.length === 0 || !entries.some((e) => e.kind === "folder" || e.kind === "list")) {
    return ignored("not-followed");
  }
  try {
    const read = await deps.tracker.getTask(webhook.adminTelegramUserId, event.taskId);
    const where = await findFollowed(webhook.adminTelegramUserId, read.listId, entries, deps);
    if (where === null) return ignored("not-followed");
    return { changes, task: { name: read.name, location: where, url: read.url } };
  } catch (err) {
    if (!isExpected(err)) throw err;
    deps.logger.log({
      event: "clickup-read-task",
      outcome: "error",
      errorCode: (err as Error).name,
      ...(err instanceof TrackerUnavailableError && err.reason ? { reason: err.reason } : {}),
      teamId: webhook.teamId,
    });
    return isPassing(err) ? { kind: "retry" } : ignored("unreadable");
  }
}

// The webhook must already be authenticated. A task is announced only while its
// list is followed.
export async function announceTrackerEvent(
  webhook: TrackerWebhook,
  event: TrackerEvent,
  deps: AnnounceTrackerEventDeps,
): Promise<AnnounceTrackerEventResult> {
  if (event.changes.length === 0) return { kind: "handled", announced: 0 };

  const read = await (webhook.listId ? readFromList : readFromSelection)(webhook, event, deps);
  if ("kind" in read) return read;
  const { changes, task } = read;

  const team = await deps.teamRepo.get(webhook.teamId);
  if (!team) throw new NotFoundError("Team not found for a webhook");

  const telegramIds = await findTelegramIds(webhook.teamId, changes, deps);
  let announced = 0;
  for (const change of changes) {
    // Claimed before sending: a redelivery never announces twice.
    if (!(await deps.trackerWebhookRepo.claimEvent(webhook.webhookId, change.historyItemId, deps.clock.now()))) {
      continue;
    }
    try {
      const notice = formatTrackerNotice(change, task, telegramIds);
      await deps.alertSender.send(team.chatId, webhook.threadId, notice.text, notice.spans);
    } catch (err) {
      if (err instanceof AlertSendFailedError) return { kind: "send-failed", failureClass: err.failureClass };
      throw err;
    }
    announced += 1;
  }
  return { kind: "handled", announced };
}
