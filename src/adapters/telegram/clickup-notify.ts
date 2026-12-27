// What a team admin follows in ClickUp (issue #83): a button menu in a forum
// topic over folders, lists and event types, backed by one Workspace webhook.
// Each button carries the state it sets, so a redelivered tap changes nothing.
// The menu and its replies are seen by that admin alone; they edit a draft that
// applies on done, when the topic is told the outcome.

import { InlineKeyboard, type Bot, type Context } from "grammy";
import { plain, TRACKER_EVENT_KINDS, type TrackerEventKind } from "../../domain/clickup";
import {
  PublishFailedError,
  TrackerUnavailableError,
  TrackerWebhookRefusedError,
  TrackerWriteUncertainError,
} from "../../domain/errors";
import type { TeamId } from "../../domain/ids";
import type {
  FollowedEntry,
  TaskTracker,
  TrackerCache,
  TrackerFolder,
  TrackerList,
  TrackerSelectionRepo,
  TrackerSettingsRepo,
  TrackerWebhook,
  TrackerWebhooks,
} from "../../domain/ports";
import { joinLinesWithinLimit } from "../../domain/text-limit";
import { cached, cachedFolders } from "../../domain/tracker-cache";
import { resolveTeamWorkspace } from "../../domain/usecases/list-my-tasks";
import type { ClickUpCommandDeps } from "./clickup-commands";
import { formatMyTasks } from "./clickup-format";
import type { DomainErrorReplies } from "./command-outcome";
import { clickupCopy } from "./copy";

const PAGE_SIZE = 8;
const LABEL_MAX = 48;
// Leaves room for the rest of the confirmation within one message.
const TARGETS_MAX = 3000;

export interface ClickUpNotifyGate {
  teamAction(
    ctx: Context,
    event: string,
    action: (context: { tracker: TaskTracker; settings: TrackerSettingsRepo; teamId: TeamId; userId: number }) => Promise<void>,
    reply?: (text: string) => Promise<unknown>,
  ): Promise<void>;
  isAdmin(teamId: TeamId, userId: number): Promise<boolean>;
  errorReplies: DomainErrorReplies;
  failureReason(err: unknown): { reason?: string };
}

interface FolderItem extends TrackerFolder {
  spaceId: string;
  label: string;
}

interface Tree {
  folders: FolderItem[];
  // The lists outside any folder.
  lists: TrackerList[];
}

interface Screen {
  text: string;
  keyboard: InlineKeyboard;
}

const label = (checked: boolean, icon: string, name: string) =>
  `${checked ? "✅" : "⬜"} ${icon} ${Array.from(name).slice(0, LABEL_MAX).join("")}`;

async function loadTree(
  tracker: TaskTracker,
  cache: TrackerCache | undefined,
  userId: number,
  workspaceId: string,
  fresh = false,
): Promise<Tree> {
  const at = `${userId}:${workspaceId}`;
  const spaces = await cached(cache, `spaces:${at}`, () => tracker.listSpaces(userId, workspaceId), fresh);
  const folders: FolderItem[] = [];
  // One space at a time, to spare the tracker's rate limit.
  for (const space of spaces) {
    for (const folder of await cachedFolders(tracker, cache, userId, space.id, fresh)) {
      const name = spaces.length > 1 ? `${space.name} / ${folder.name}` : folder.name;
      folders.push({ ...folder, spaceId: space.id, label: name });
    }
  }
  const all = await cached(cache, `lists:${at}`, () => tracker.listTaskLists(userId, workspaceId), fresh);
  const lists = all.filter((list) => list.folder === null);
  return { folders, lists };
}

const has = (entries: FollowedEntry[], kind: FollowedEntry["kind"], id: string) =>
  entries.some((entry) => entry.kind === kind && entry.id === id);

function rootScreen(tree: Tree, entries: FollowedEntry[], wanted: number): Screen {
  const items = [...tree.folders, ...tree.lists];
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const page = Math.min(Math.max(wanted, 0), pages - 1);
  const keyboard = new InlineKeyboard();
  for (const item of items.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)) {
    if ("lists" in item) {
      const on = has(entries, "folder", item.id);
      keyboard
        .text(label(on, "📂", item.label), `cu:F:${item.spaceId}:${item.id}:${on ? 0 : 1}:${page}`)
        .text("›", `cu:o:${item.spaceId}:${item.id}`)
        .row();
    } else {
      const on = has(entries, "list", item.id);
      keyboard.text(label(on, "📄", item.name), `cu:L:${item.id}:${on ? 0 : 1}:${page}`).row();
    }
  }
  if (page > 0) keyboard.text(clickupCopy.previousPage, `cu:r:${page - 1}`);
  if (page < pages - 1) keyboard.text(clickupCopy.nextPage, `cu:r:${page + 1}`);
  if (pages > 1) keyboard.row();
  keyboard.text(clickupCopy.eventsButton, "cu:e").row().text(clickupCopy.doneButton, "cu:ok");
  return { text: clickupCopy.menu(page + 1, pages), keyboard };
}

function folderScreen(folder: TrackerFolder, spaceId: string, entries: FollowedEntry[], wanted: number): Screen {
  const pages = Math.max(1, Math.ceil(folder.lists.length / PAGE_SIZE));
  const page = Math.min(Math.max(wanted, 0), pages - 1);
  const whole = has(entries, "folder", folder.id);
  const at = `${spaceId}:${folder.id}`;
  const keyboard = new InlineKeyboard()
    .text(label(whole, "📂", clickupCopy.wholeFolder), `cu:W:${at}:${whole ? 0 : 1}:${page}`)
    .row();
  for (const list of folder.lists.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)) {
    const on = whole ? !has(entries, "excluded", list.id) : has(entries, "list", list.id);
    keyboard.text(label(on, "📄", list.name), `cu:l:${at}:${list.id}:${on ? 0 : 1}:${page}`).row();
  }
  if (page > 0) keyboard.text(clickupCopy.previousPage, `cu:o:${at}:${page - 1}`);
  if (page < pages - 1) keyboard.text(clickupCopy.nextPage, `cu:o:${at}:${page + 1}`);
  if (pages > 1) keyboard.row();
  keyboard.text(clickupCopy.backButton, "cu:r:0");
  return { text: clickupCopy.folderMenu(plain(folder.name)), keyboard };
}

function eventScreen(entries: FollowedEntry[]): Screen {
  const keyboard = new InlineKeyboard();
  for (const kind of TRACKER_EVENT_KINDS) {
    const on = has(entries, "event", kind);
    keyboard.text(`${on ? "✅" : "⬜"} ${clickupCopy.eventLabels[kind]}`, `cu:E:${kind}:${on ? 0 : 1}`).row();
  }
  keyboard.text(clickupCopy.backButton, "cu:r:0");
  return { text: clickupCopy.eventsMenu, keyboard };
}

// The selection as the two lists of an announcement.
function summary(entries: FollowedEntry[]): [targets: string, events: string] {
  const targets = entries.flatMap((entry) => {
    if (entry.kind === "list") {
      return `• 📄 ${plain(entry.folderName === null ? entry.name : `${entry.folderName} / ${entry.name}`)}`;
    }
    if (entry.kind !== "folder") return [];
    const left = entries.filter((e) => e.kind === "excluded" && e.parentId === entry.id).map((e) => plain(e.name));
    return `• 📂 ${plain(entry.name)} (${clickupCopy.folderCoverage(left.join(", "))})`;
  });
  const events = TRACKER_EVENT_KINDS.filter((kind) => has(entries, "event", kind)).map(
    (kind) => `• ${clickupCopy.eventLabels[kind]}`,
  );
  return [joinLinesWithinLimit(targets, TARGETS_MAX), events.join("\n")];
}

// Where an admin's unsaved choices are kept.
const draftOf = (workspaceId: string, userId: number) => `${workspaceId}#draft:${userId}`;

// Makes `to` hold what `from` holds. True when that changed something.
async function copySelection(
  selection: TrackerSelectionRepo,
  teamId: TeamId,
  from: string,
  to: string,
): Promise<boolean> {
  const [source, target] = [await selection.get(teamId, from), await selection.get(teamId, to)];
  const gone = target.filter((entry) => !has(source, entry.kind, entry.id));
  const added = source.filter((entry) => !has(target, entry.kind, entry.id));
  for (const entry of gone) await selection.set(teamId, to, entry, false);
  for (const entry of added) await selection.set(teamId, to, entry, true);
  return gone.length > 0 || added.length > 0;
}

// An older setup follows one list with every event: the menu starts from that.
async function seedFromOlderSetup(
  webhook: TrackerWebhook,
  tree: Tree,
  selection: TrackerSelectionRepo,
  draft: string,
): Promise<void> {
  const { teamId, listId } = webhook;
  if ((await selection.get(teamId, draft)).length > 0) return;
  const loose = tree.lists.find((list) => list.id === listId);
  const folder = tree.folders.find((f) => f.lists.some((list) => list.id === listId));
  const name = loose?.name ?? folder?.lists.find((list) => list.id === listId)?.name;
  if (name === undefined) return;
  await selection.set(teamId, draft, { kind: "list", id: listId, name, folderName: folder?.name ?? null }, true);
  for (const kind of TRACKER_EVENT_KINDS) {
    await selection.set(teamId, draft, { kind: "event", id: kind, name: kind }, true);
  }
}

export function registerClickUpNotify(bot: Bot, deps: ClickUpCommandDeps, gate: ClickUpNotifyGate): void {
  // False when ClickUp did not confirm: only the person who created a webhook
  // can delete it, and the bot never acts with someone else's login for this.
  async function deleteRemote(api: TrackerWebhooks, userId: number, webhook: TrackerWebhook): Promise<boolean> {
    try {
      await api.deleteWebhook(userId, { workspaceId: webhook.workspaceId, webhookId: webhook.webhookId });
      return true;
    } catch (err) {
      const errorCode = err instanceof Error ? err.name : "UnknownError";
      if (!(errorCode in gate.errorReplies)) throw err;
      deps.logger.log({
        event: "clickup-delete-webhook",
        outcome: "error",
        errorCode,
        ...gate.failureReason(err),
        teamId: webhook.teamId,
      });
      return false;
    }
  }

  // Seen by that person alone. Never falls back to showing it to the topic.
  async function whisper(ctx: Context, userId: number, text: string, keyboard?: InlineKeyboard): Promise<void> {
    const markup = keyboard && { reply_markup: keyboard };
    if (ctx.chat?.type === "private") {
      await ctx.reply(text, markup);
      return;
    }
    try {
      await ctx.reply(text, { ...markup, ephemeral_message_parameters: { receiver_user_id: userId } });
    } catch (err) {
      const errorCode = err instanceof Error ? err.name : "UnknownError";
      deps.logger.log({ event: "clickup-menu", outcome: "error", errorCode, reason: "ephemeral-refused" });
      await ctx.reply(clickupCopy.menuUnavailable);
    }
  }

  // Tells the topic; the change already happened, so a failure is only logged.
  async function announce(chatId: number, threadId: number, text: string): Promise<void> {
    try {
      await deps.chatPublisher.post(chatId, threadId, text);
    } catch (err) {
      if (!(err instanceof PublishFailedError)) throw err;
      deps.logger.log({ event: "clickup-announce", outcome: "error", errorCode: err.name });
    }
  }

  // Logs why ClickUp did not do it and tells the admin.
  async function explainFailure(ctx: Context, teamId: TeamId, event: string, err: unknown): Promise<void> {
    const reply = (text: string) => whisper(ctx, ctx.from!.id, text);
    if (err instanceof TrackerWebhookRefusedError) {
      deps.logger.log({ event, outcome: "refused", errorCode: err.name, reason: err.reason, teamId });
      await reply(err.reason === "role" ? clickupCopy.notifyRoleRequired : clickupCopy.notifyEndpointRefused);
      return;
    }
    if (!(err instanceof TrackerUnavailableError || err instanceof TrackerWriteUncertainError)) throw err;
    deps.logger.log({ event, outcome: "error", errorCode: err.name, ...gate.failureReason(err), teamId });
    await reply(clickupCopy.notifyFailed);
  }

  // True when the person's own webhook list still holds it, reactivated if
  // ClickUp had stopped calling it. Listing also checks their ClickUp role.
  async function isAlive(api: TrackerWebhooks, userId: number, webhook: TrackerWebhook): Promise<boolean> {
    const { workspaceId, webhookId } = webhook;
    const found = (await api.listWebhooks(userId, workspaceId)).find((w) => w.id === webhookId);
    if (!found) return false;
    if (found.status !== null && found.status !== "active") {
      await api.reactivateWebhook(userId, { workspaceId, webhookId });
    }
    return true;
  }

  // Keeps a working Workspace webhook in place, else creates one. False when
  // ClickUp did not confirm either; whatever was there before stays.
  async function ensureWebhook(
    ctx: Context,
    context: { teamId: TeamId; userId: number; workspaceId: string; threadId: number },
  ): Promise<boolean> {
    const webhooks = deps.trackerWebhooks!;
    const { teamId, userId, workspaceId, threadId } = context;
    const previous = await webhooks.repo.findByTeam(teamId);
    const current = previous && previous.listId === "" && previous.workspaceId === workspaceId ? previous : null;
    const kept = current && (await webhooks.repo.readSecret(current));
    if (current && kept) {
      let alive: boolean;
      try {
        alive = await isAlive(webhooks.api, userId, current);
      } catch (err) {
        await explainFailure(ctx, teamId, "clickup-check-webhook", err);
        return false;
      }
      if (alive) {
        await webhooks.repo.save({ ...current, threadId, adminTelegramUserId: userId }, kept, deps.clock.now());
        return true;
      }
    }
    let created: { id: string; secret: string };
    try {
      created = await webhooks.api.createWebhook(userId, { workspaceId, endpoint: webhooks.endpoint });
    } catch (err) {
      await explainFailure(ctx, teamId, "clickup-create-webhook", err);
      return false;
    }
    if (previous) {
      await deleteRemote(webhooks.api, userId, previous);
      await webhooks.repo.remove(teamId);
    }
    await webhooks.repo.save(
      { teamId, webhookId: created.id, workspaceId, listId: "", threadId, adminTelegramUserId: userId },
      created.secret,
      deps.clock.now(),
    );
    return true;
  }

  // Common gate of the command and its buttons: an admin, in a topic, with
  // everything configured and a workspace to read.
  async function menuAction(
    ctx: Context,
    event: string,
    refuse: (text: string) => Promise<unknown>,
    action: (context: {
      tracker: TaskTracker;
      selection: TrackerSelectionRepo;
      teamId: TeamId;
      userId: number;
      workspaceId: string;
      threadId: number;
    }) => Promise<void>,
  ): Promise<void> {
    const reply = (text: string) => whisper(ctx, ctx.from!.id, text);
    await gate.teamAction(ctx, event, async ({ tracker, settings, teamId, userId }) => {
      const selection = deps.trackerSelectionRepo;
      if (!deps.trackerWebhooks || !selection) {
        await refuse(clickupCopy.notConfigured);
        return;
      }
      if (!(await gate.isAdmin(teamId, userId))) {
        await refuse(clickupCopy.adminOnly);
        return;
      }
      const message = ctx.msg;
      const threadId = message?.is_topic_message ? message.message_thread_id : undefined;
      if (threadId === undefined) {
        await refuse(clickupCopy.notifyTopic);
        return;
      }
      const workspace = await resolveTeamWorkspace(
        { teamId, telegramUserId: userId },
        { taskTracker: tracker, trackerSettingsRepo: settings },
      );
      if (workspace.kind !== "ok") {
        await reply(formatMyTasks(workspace));
        return;
      }
      await action({ tracker, selection, teamId, userId, workspaceId: workspace.workspaceId, threadId });
    }, reply);
  }

  bot.command("clickup_notify", (ctx) =>
    menuAction(
      ctx,
      "clickup-notify",
      (text) => whisper(ctx, ctx.from!.id, text),
      async ({ tracker, selection, teamId, userId, workspaceId }) => {
        // Reopening the menu shows what ClickUp has now.
        const tree = await loadTree(tracker, deps.trackerCache, userId, workspaceId, true);
        const webhook = await deps.trackerWebhooks!.repo.findByTeam(teamId);
        const draft = draftOf(workspaceId, userId);
        await copySelection(selection, teamId, workspaceId, draft);
        if (webhook?.listId && webhook.workspaceId === workspaceId) {
          await seedFromOlderSetup(webhook, tree, selection, draft);
        }
        const screen = rootScreen(tree, await selection.get(teamId, draft), 0);
        await whisper(ctx, userId, screen.text, screen.keyboard);
      },
    ),
  );

  bot.callbackQuery(/^cu:/, async (ctx) => {
    let answered = false;
    // Best effort: a redelivered or expired tap cannot be answered.
    const answer = async (text?: string) => {
      if (answered) return;
      answered = true;
      try {
        await ctx.answerCallbackQuery(text ? { text, show_alert: true } : {});
      } catch {
        deps.logger.log({ event: "clickup-menu", outcome: "error", reason: "answer-failed" });
      }
    };
    const shown = ctx.callbackQuery.message?.ephemeral_message_id;
    const show = async (screen: Screen) => {
      try {
        await ctx.api.editEphemeralMessageText(ctx.chat!.id, ctx.from.id, shown!, screen.text, {
          reply_markup: screen.keyboard,
        });
      } catch {
        // Telegram refuses an edit that changes nothing.
        deps.logger.log({ event: "clickup-menu", outcome: "error", reason: "edit-failed" });
      }
    };

    await menuAction(ctx, "clickup-menu", answer, async (context) => {
      const { tracker, selection, teamId, userId, workspaceId } = context;
      // A menu left in the open, from before menus were private.
      if (shown === undefined) return answer(clickupCopy.menuExpired);
      const draft = draftOf(workspaceId, userId);
      const set = (entry: Parameters<TrackerSelectionRepo["set"]>[2], on: boolean) =>
        selection.set(teamId, draft, entry, on);
      const entries = () => selection.get(teamId, draft);
      const [, action = "", ...args] = ctx.callbackQuery.data.split(":");
      const root = async (page: number) =>
        show(rootScreen(await loadTree(tracker, deps.trackerCache, userId, workspaceId), await entries(), page));
      const findFolder = async (spaceId: string, folderId: string) =>
        (await cachedFolders(tracker, deps.trackerCache, userId, spaceId)).find((folder) => folder.id === folderId);
      // Following a list on its own also forgets that it was once left out of a
      // folder, which it may since have been moved out of.
      const setList = async (list: { id: string; name: string }, folderName: string | null, on: boolean) => {
        await set({ kind: "list", id: list.id, name: list.name, folderName }, on);
        if (on) await set({ kind: "excluded", id: list.id }, false);
      };
      // Following or dropping a whole folder forgets the choices inside it.
      const setFolder = async (folder: TrackerFolder, spaceId: string, on: boolean) => {
        await set({ kind: "folder", id: folder.id, name: folder.name, parentId: spaceId }, on);
        for (const entry of await entries()) {
          const inside =
            (entry.kind === "excluded" && entry.parentId === folder.id) ||
            (entry.kind === "list" && folder.lists.some((list) => list.id === entry.id));
          if (inside) await set(entry, false);
        }
      };

      if (action === "ok") {
        const chosen = await entries();
        if (!chosen.some((e) => e.kind === "folder" || e.kind === "list")) return answer(clickupCopy.nothingSelected);
        if (!chosen.some((e) => e.kind === "event")) return answer(clickupCopy.noEventSelected);
        await answer();
        const previous = await deps.trackerWebhooks!.repo.findByTeam(teamId);
        if (!(await ensureWebhook(ctx, context))) return;
        const changed = await copySelection(selection, teamId, draft, workspaceId);
        const turnedOn = !previous || previous.listId !== "";
        if (!turnedOn && !changed && previous.threadId === context.threadId) {
          return whisper(ctx, userId, clickupCopy.noChanges);
        }
        await whisper(ctx, userId, clickupCopy.notifyOnPrivate);
        const headline = turnedOn ? clickupCopy.announceOn : clickupCopy.announceChanged;
        const who = plain(ctx.from.first_name);
        await announce(ctx.chat!.id, context.threadId, headline(who, ...summary(await entries())));
        return;
      }
      await answer();

      if (action === "r") return root(Number(args[0]));
      if (action === "e") return show(eventScreen(await entries()));
      if (action === "E") {
        const [kind, on] = args;
        if (!TRACKER_EVENT_KINDS.includes(kind as TrackerEventKind)) return;
        await set({ kind: "event", id: kind!, name: kind }, on === "1");
        return show(eventScreen(await entries()));
      }
      if (action === "L") {
        const [listId, on, page] = args;
        const tree = await loadTree(tracker, deps.trackerCache, userId, workspaceId);
        const list = tree.lists.find((l) => l.id === listId);
        if (list) await setList(list, null, on === "1");
        return show(rootScreen(tree, await entries(), Number(page)));
      }
      if (action === "F") {
        const [spaceId = "", folderId = "", on, page] = args;
        const tree = await loadTree(tracker, deps.trackerCache, userId, workspaceId);
        const folder = tree.folders.find((f) => f.id === folderId);
        if (folder) await setFolder(folder, spaceId, on === "1");
        return show(rootScreen(tree, await entries(), Number(page)));
      }

      const [spaceId = "", folderId = ""] = args;
      const folder = await findFolder(spaceId, folderId);
      if (!folder) return root(0);
      if (action === "o") return show(folderScreen(folder, spaceId, await entries(), Number(args[2] ?? 0)));
      if (action === "W") {
        const [, , on, page] = args;
        await setFolder(folder, spaceId, on === "1");
        return show(folderScreen(folder, spaceId, await entries(), Number(page)));
      }
      if (action === "l") {
        const [, , listId, on, page] = args;
        const list = folder.lists.find((l) => l.id === listId);
        if (list && has(await entries(), "folder", folder.id)) {
          await set({ kind: "excluded", id: list.id, name: list.name, parentId: folder.id }, on !== "1");
        } else if (list) {
          await setList(list, folder.name, on === "1");
        }
        return show(folderScreen(folder, spaceId, await entries(), Number(page)));
      }
    });
    await answer();
  });

  bot.command("clickup_notify_off", (ctx) => {
    const reply = (text: string) => whisper(ctx, ctx.from!.id, text);
    return gate.teamAction(ctx, "clickup-notify-off", async ({ teamId, userId }) => {
      const webhooks = deps.trackerWebhooks;
      if (!webhooks) {
        await reply(clickupCopy.notConfigured);
        return;
      }
      if (!(await gate.isAdmin(teamId, userId))) {
        await reply(clickupCopy.adminOnly);
        return;
      }
      if (!ctx.message?.is_topic_message) {
        await reply(clickupCopy.notifyTopic);
        return;
      }
      const webhook = await webhooks.repo.findByTeam(teamId);
      if (!webhook) {
        await reply(clickupCopy.notifyAlreadyOff);
        return;
      }
      const deleted = await deleteRemote(webhooks.api, userId, webhook);
      // Without the row its events are refused, so nothing else is announced.
      await webhooks.repo.remove(teamId);
      await reply(deleted ? clickupCopy.notifyOff : clickupCopy.notifyOffKept);
      await announce(ctx.chat.id, webhook.threadId, clickupCopy.announceOff(plain(ctx.from!.first_name)));
    }, reply);
  });
}
