import { Bot } from "grammy";
import type { Update } from "grammy/types";
import { registerClickUpCommands } from "../../src/adapters/telegram/clickup-commands";
import { createSafeLogger } from "../../src/adapters/log/safe-logger";
import { asMemberId, asMembershipId, asTeamId } from "../../src/domain/ids";
import type { TeamId } from "../../src/domain/ids";
import type {
  TaskTracker,
  FollowedEntry,
  TrackerAccounts,
  TrackerCache,
  TrackerSelectionRepo,
  TrackerSettings,
  TrackerSettingsRepo,
  TrackerWebhook,
  TrackerWebhookRepo,
  TrackerWebhooks,
} from "../../src/domain/ports";
import {
  fakeChatPublisher,
  fakeClock,
  fakeFeedbackRepo,
  fakeIdGen,
  fakeMemberRepo,
  fakeMembershipRepo,
  fakeNlConfirmationRepo,
  fakeRepoTopicLinkRepo,
} from "../fakes";

export const TEAM = asTeamId("team-1");
export const GROUP_ID = -100;

// Records every call, so tests can assert who was asked for.
function traced<T extends object>(target: T): T & { seen: unknown[][] } {
  const seen: unknown[][] = [];
  const wrapped = Object.fromEntries(
    Object.entries(target).map(([name, fn]) => [
      name,
      (...args: unknown[]) => {
        seen.push([name, ...args]);
        return (fn as (...a: unknown[]) => unknown)(...args);
      },
    ]),
  ) as T;
  return { ...wrapped, seen };
}

export function fakeTaskTracker(overrides: Partial<TaskTracker & TrackerWebhooks> = {}) {
  return traced<TaskTracker & TrackerWebhooks>({
    createWebhook: async () => ({ id: "wh-1", secret: "s3cret" }),
    listWebhooks: async () => [{ id: "wh-1", status: "active" }],
    reactivateWebhook: async () => {},
    deleteWebhook: async () => {},
    getTask: async () => ({ name: "Ship", url: "https://app.clickup.com/t/a", listId: "5" }),
    currentUser: async () => ({ id: 7, username: "ana" }),
    listWorkspaces: async () => [{ id: "9", name: "Team" }],
    listTaskLists: async () => [{ id: "5", name: "Backlog", space: "Product", folder: null }],
    listOpenTasks: async () => ({ tasks: [], hasMore: false }),
    listSpaces: async () => [{ id: "20", name: "Product" }],
    listFolders: async () => [],
    createTask: async (_user, task) => ({ name: task.name, url: "https://app.clickup.com/t/new" }),
    ...overrides,
  });
}

export const LINK = "https://mcp.example/authorize?state=abc";

export function fakeTrackerAccounts(overrides: Partial<TrackerAccounts> = {}) {
  return traced<TrackerAccounts>({
    startConnection: async () => ({ url: LINK }),
    confirm: async () => {},
    disconnect: async () => {},
    ...overrides,
  });
}

export function fakeTrackerSettingsRepo(): TrackerSettingsRepo {
  const rows = new Map<TeamId, TrackerSettings>();
  return {
    get: async (teamId) => rows.get(teamId) ?? null,
    setWorkspace: async (teamId, workspaceId) => {
      rows.set(teamId, { workspaceId, listId: null, listName: null });
    },
    setDefaultList: async (teamId, workspaceId, list) => {
      rows.set(teamId, { workspaceId, listId: list.id, listName: list.name });
    },
  };
}

export function fakeTrackerSelectionRepo(): TrackerSelectionRepo {
  const rows = new Map<string, FollowedEntry>();
  return {
    get: async (teamId, workspaceId) =>
      [...rows].filter(([key]) => key.startsWith(`${teamId}|${workspaceId}|`)).map(([, entry]) => entry),
    set: async (teamId, workspaceId, entry, on) => {
      const key = `${teamId}|${workspaceId}|${entry.kind}|${entry.id}`;
      if (on) rows.set(key, { name: entry.id, parentId: null, folderName: null, ...entry });
      else rows.delete(key);
    },
  };
}

export function fakeTrackerWebhookRepo(): TrackerWebhookRepo {
  const rows = new Map<TeamId, TrackerWebhook>();
  return {
    findByTeam: async (teamId) => rows.get(teamId) ?? null,
    findByWebhookId: async (id) => [...rows.values()].find((row) => row.webhookId === id) ?? null,
    readSecret: async () => "s3cret" as string | null,
    save: async (webhook) => {
      rows.set(webhook.teamId, webhook);
    },
    remove: async (teamId) => {
      rows.delete(teamId);
    },
    claimEvent: async () => true,
  };
}

export async function makeClickUpBot(
  options: {
    tracker?: TaskTracker & Partial<TrackerWebhooks>;
    accounts?: TrackerAccounts;
    configured?: boolean;
    role?: "admin" | "member";
    cache?: TrackerCache;
    // Telegram refuses messages only one person sees.
    noEphemeral?: boolean;
  } = {},
) {
  const bot = new Bot("000000000:TEST-TOKEN-NOT-REAL", {
    botInfo: { id: 1, is_bot: true, first_name: "TestBot", username: "test_bot" } as never,
  });
  // `to` is set on a message only that person sees.
  const replies: Array<{ chatId: number; text: string; to?: number }> = [];
  type Button = { text: string; callback_data: string };
  // The buttons of the menu as last drawn, and the answers to taps.
  const menu: { text: string; buttons: Button[] } = { text: "", buttons: [] };
  const answers: Array<string | undefined> = [];
  bot.api.config.use((_prev, method, payload) => {
    const markup = (payload as { reply_markup?: { inline_keyboard: Button[][] } }).reply_markup;
    if (markup) {
      menu.text = (payload as { text: string }).text;
      menu.buttons = markup.inline_keyboard.flat();
    }
    if (method === "answerCallbackQuery") answers.push((payload as { text?: string }).text);
    if (method === "sendMessage") {
      const p = payload as { chat_id: number; text: string; ephemeral_message_parameters?: { receiver_user_id?: number } };
      const to = p.ephemeral_message_parameters?.receiver_user_id;
      if (to !== undefined && options.noEphemeral) {
        return Promise.resolve({ ok: false, error_code: 400, description: "Bad Request" } as never);
      }
      replies.push({ chatId: p.chat_id, text: p.text, ...(to !== undefined && { to }) });
    }
    return Promise.resolve({ ok: true, result: { message_id: replies.length } } as never);
  });

  const memberRepo = fakeMemberRepo();
  const membershipRepo = fakeMembershipRepo(memberRepo);
  const member = await memberRepo.upsert({ id: asMemberId("m-1"), telegramUserId: 42, createdAt: 0 });
  await membershipRepo.create(
    { id: asMembershipId("ms-1"), teamId: TEAM, memberId: member.id, role: options.role ?? "member", joinedAt: 0 },
    { action: "join", target: "ms-1" } as never,
  );

  const tracker = options.tracker ?? fakeTaskTracker();
  const chatPublisher = fakeChatPublisher();
  const trackerSettingsRepo = fakeTrackerSettingsRepo();
  const feedbackRepo = fakeFeedbackRepo();
  const nlConfirmationRepo = fakeNlConfirmationRepo();
  const trackerWebhookRepo = fakeTrackerWebhookRepo();
  const trackerSelectionRepo = fakeTrackerSelectionRepo();
  registerClickUpCommands(bot, {
    trackerWebhooks:
      options.configured === false
        ? undefined
        : { api: tracker as unknown as TrackerWebhooks, repo: trackerWebhookRepo, endpoint: "https://bot.example/clickup/webhook" },
    feedbackRepo,
    repoTopicLinkRepo: fakeRepoTopicLinkRepo(),
    nlConfirmationRepo,
    idGen: fakeIdGen(),
    taskTracker: options.configured === false ? undefined : tracker,
    trackerAccounts: options.configured === false ? undefined : (options.accounts ?? fakeTrackerAccounts()),
    membershipRepo,
    memberRepo,
    chatPublisher,
    trackerSettingsRepo,
    trackerSelectionRepo,
    trackerCache: options.cache,
    clock: fakeClock(),
    logger: createSafeLogger(),
    resolveTeam: async () => TEAM,
  });

  let updateId = 0;
  const send = (text: string, chat: "private" | "group" | "topic" = "private", userId = 42) => {
    updateId += 1;
    const command = /^\/\w+/.exec(text)?.[0];
    return bot.handleUpdate({
      update_id: updateId,
      message: {
        message_id: updateId,
        date: 0,
        text,
        from: { id: userId, is_bot: false, first_name: "Ana" },
        chat: chat === "private" ? { id: userId, type: "private" } : { id: GROUP_ID, type: "supergroup" },
        ...(command ? { entities: [{ type: "bot_command", offset: 0, length: command.length }] } : {}),
        ...(chat === "topic" ? { is_topic_message: true, message_thread_id: 7 } : {}),
      },
    } as Update);
  };

  // Taps the button whose label contains `label`, in the topic.
  const tap = async (label: string, userId = 42) => {
    const button = menu.buttons.find((b) => b.text.includes(label));
    if (!button) throw new Error(`No button "${label}" in: ${menu.buttons.map((b) => b.text).join(" | ")}`);
    await press(button.callback_data, userId);
  };
  const press = (data: string, userId = 42, ephemeral = true) => {
    updateId += 1;
    return bot.handleUpdate({
      update_id: updateId,
      callback_query: {
        id: String(updateId),
        chat_instance: "1",
        data,
        from: { id: userId, is_bot: false, first_name: "Ana" },
        message: {
          message_id: ephemeral ? 0 : 1,
          ...(ephemeral && { ephemeral_message_id: 5 }),
          date: 1,
          chat: { id: GROUP_ID, type: "supergroup" },
          is_topic_message: true,
          message_thread_id: 7,
        },
      },
    } as Update);
  };

  return { send, tap, press, menu, answers, trackerSelectionRepo, replies, tracker, trackerSettingsRepo, trackerWebhookRepo, chatPublisher, feedbackRepo, nlConfirmationRepo };
}
