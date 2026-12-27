import { Bot } from "grammy";
import type { Update } from "grammy/types";
import { registerClickUpCommands } from "../../src/adapters/telegram/clickup-commands";
import { createSafeLogger } from "../../src/adapters/log/safe-logger";
import { asMemberId, asMembershipId, asTeamId } from "../../src/domain/ids";
import type { TeamId } from "../../src/domain/ids";
import type {
  TaskTracker,
  TrackerAccounts,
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
  } = {},
) {
  const bot = new Bot("000000000:TEST-TOKEN-NOT-REAL", {
    botInfo: { id: 1, is_bot: true, first_name: "TestBot", username: "test_bot" } as never,
  });
  const replies: Array<{ chatId: number; text: string }> = [];
  bot.api.config.use((_prev, method, payload) => {
    if (method === "sendMessage") {
      const p = payload as { chat_id: number; text: string };
      replies.push({ chatId: p.chat_id, text: p.text });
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

  return { send, replies, tracker, trackerSettingsRepo, trackerWebhookRepo, chatPublisher, feedbackRepo, nlConfirmationRepo };
}
