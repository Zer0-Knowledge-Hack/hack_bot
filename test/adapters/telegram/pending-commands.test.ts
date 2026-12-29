import { describe, expect, it } from "vitest";
import { Bot } from "grammy";
import { registerPendingCommands, parseUtcHour } from "../../../src/adapters/telegram/pending-commands";
import { clickupCopy, digestCopy, pendingCopy } from "../../../src/adapters/telegram/copy";
import { formatMyPending } from "../../../src/adapters/telegram/pending-format";
import { asMemberId, asMembershipId, asTeamId } from "../../../src/domain/ids";
import type { RepoFullName } from "../../../src/domain/github";
import type {
  DigestSettingsRepo,
  GithubPendingSource,
  TeamDigestSettings,
} from "../../../src/domain/ports";
import worker, { createScheduledHandler } from "../../../src/index";
import type { Env } from "../../../src/env";
import {
  fakeChatPublisher,
  fakeClock,
  fakeGithubOrgClaimRepo,
  fakeLogger,
  fakeMemberRepo,
  fakeMembershipRepo,
  fakeProfileRepo,
  fakeRepoTopicLinkRepo,
} from "../../fakes";
import { fakeTaskTracker, fakeTrackerSettingsRepo } from "../../support/clickup-bot";

const TEAM = asTeamId("team-cmd");
const USER_ID = 42;
const GROUP_ID = -100123;

function fakeDigestSettingsRepo(): DigestSettingsRepo {
  const settings = new Map<string, TeamDigestSettings>();
  const optOuts = new Set<string>();
  return {
    getTeamSettings: async (teamId) => settings.get(teamId) ?? null,
    upsertTeamSettings: async (s) => {
      settings.set(s.teamId, s);
    },
    listEnabledTeamsForHour: async (hourUtc) =>
      [...settings.values()].filter((s) => s.enabled && s.hourUtc === hourUtc),
    isUserOptedOut: async (teamId, userId) => optOuts.has(`${teamId}:${userId}`),
    setUserOptOut: async (teamId, userId, flag) => {
      const k = `${teamId}:${userId}`;
      if (flag) optOuts.add(k);
      else optOuts.delete(k);
    },
    listOptedOutUserIds: async (teamId) => {
      const out = new Set<number>();
      for (const k of optOuts) {
        const [t, u] = k.split(":");
        if (t === teamId) out.add(Number(u));
      }
      return out;
    },
    listTeamRecipients: async () => [],
    claimDailyDelivery: async () => true,
  };
}

async function makePendingBot(options: {
  role?: "member" | "admin";
  publishFails?: boolean;
  githubSource?: GithubPendingSource;
} = {}) {
  const bot = new Bot("test:token", {
    botInfo: {
      id: 1,
      is_bot: true,
      first_name: "TestBot",
      username: "test_bot",
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
    } as never,
  });
  const replies: Array<{ chatId: number; text: string }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === "sendMessage") {
      const p = payload as { chat_id: number; text: string };
      replies.push({ chatId: Number(p.chat_id), text: String(p.text) });
      return { ok: true, result: { message_id: replies.length } } as never;
    }
    return { ok: true, result: {} } as never;
  });

  const memberRepo = fakeMemberRepo();
  const membershipRepo = fakeMembershipRepo(memberRepo);
  const profileRepo = fakeProfileRepo();
  const repoTopicLinkRepo = fakeRepoTopicLinkRepo();
  const githubOrgClaimRepo = fakeGithubOrgClaimRepo();
  githubOrgClaimRepo.rows.push({ teamId: TEAM, orgLogin: "org" });
  const digestSettingsRepo = fakeDigestSettingsRepo();
  const chatPublisher = fakeChatPublisher({ throws: options.publishFails });
  const logger = fakeLogger();

  await memberRepo.upsert({ id: asMemberId("m-1"), telegramUserId: USER_ID, createdAt: 0 });
  await membershipRepo.create(
    {
      id: asMembershipId("ms-1"),
      teamId: TEAM,
      memberId: asMemberId("m-1"),
      role: options.role ?? "member",
      joinedAt: 0,
    },
    {} as never,
  );
  await profileRepo.upsertField(
    TEAM,
    {
      teamId: TEAM,
      membershipId: asMembershipId("ms-1"),
      field: "github_username",
      value: "alice",
      keyVersion: null,
      updatedAt: 0,
    },
    asMembershipId("ms-1"),
    {} as never,
  );
  await repoTopicLinkRepo.upsert(TEAM, {
    teamId: TEAM,
    repoFullName: "org/repo" as RepoFullName,
    orgLogin: "org",
    threadId: 5,
    createdAt: 0,
    updatedAt: 0,
  });

  const tracker = fakeTaskTracker({
    listOpenTasks: async () => ({
      tasks: [
        {
          name: "Review roadmap",
          status: "open",
          dueDate: null,
          url: "https://app.clickup.com/t/99",
        },
      ],
      hasMore: false,
    }),
  });

  const githubPendingSource: GithubPendingSource | undefined =
    "githubSource" in options
      ? options.githubSource
      : {
          async listPendingForUser() {
            return {
              assignedIssues: [
                {
                  repo: "org/repo" as RepoFullName,
                  number: 11,
                  title: "Fix crash",
                  url: "https://github.com/org/repo/issues/11",
                  updatedAt: "",
                },
              ],
              reviewRequests: [
                {
                  repo: "org/repo" as RepoFullName,
                  number: 22,
                  title: "Refactor auth",
                  url: "https://github.com/org/repo/pull/22",
                  updatedAt: "",
                },
              ],
            };
          },
        };

  registerPendingCommands(bot, {
    memberRepo,
    membershipRepo,
    profileRepo,
    repoTopicLinkRepo,
    githubOrgClaimRepo,
    chatPublisher,
    clock: fakeClock(1_750_000_000_000),
    logger,
    taskTracker: tracker,
    trackerSettingsRepo: fakeTrackerSettingsRepo(),
    githubPendingSource,
    digestSettingsRepo,
    resolveTeam: async () => TEAM,
  });

  let updateId = 1;
  async function send(text: string, chatKind: "private" | "group" = "private") {
    const chat =
      chatKind === "private"
        ? { id: USER_ID, type: "private" as const }
        : { id: GROUP_ID, type: "supergroup" as const, title: "Team" };
    await bot.handleUpdate({
      update_id: updateId++,
      message: {
        message_id: updateId,
        date: 1,
        chat,
        from: { id: USER_ID, is_bot: false, first_name: "Alice" },
        text,
        entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }],
      },
    } as never);
  }

  return { send, replies, chatPublisher, digestSettingsRepo, logger };
}

describe("/pending command", () => {
  it("replies in DM with merged ClickUp tasks, GitHub issues, and GitHub PR review requests", async () => {
    const bot = await makePendingBot();
    await bot.send("/pending", "private");

    expect(bot.replies).toHaveLength(1);
    const text = bot.replies[0]!.text;
    expect(text).toContain("Review roadmap");
    expect(text).toContain("org/repo#11");
    expect(text).toContain("org/repo#22");
  });

  it("delivers privately when invoked in a group chat", async () => {
    const bot = await makePendingBot();
    await bot.send("/pending", "group");

    expect(bot.chatPublisher.posted).toHaveLength(1);
    expect(bot.chatPublisher.posted[0]?.chatId).toBe(USER_ID);
    expect(bot.chatPublisher.posted[0]?.text).toContain("org/repo#11");
    expect(bot.replies).toEqual([{ chatId: GROUP_ID, text: clickupCopy.sentPrivately }]);
  });

  it("asks user to start a private chat if group DM delivery fails", async () => {
    const bot = await makePendingBot({ publishFails: true });
    await bot.send("/pending", "group");
    expect(bot.replies).toEqual([{ chatId: GROUP_ID, text: clickupCopy.openPrivateFirst }]);
  });

  it("does not claim nothing is pending when a configured source is unavailable, and shows GitHub truncation note", () => {
    const degraded = formatMyPending({
      clickUp: { kind: "not-connected" },
      github: { kind: "unavailable" },
    });
    expect(degraded).not.toContain(pendingCopy.nothingPending);
    expect(degraded).toContain(pendingCopy.clickUpNotConnected);
    expect(degraded).toContain(pendingCopy.githubUnavailable);

    const truncated = formatMyPending({
      clickUp: { kind: "not-configured" },
      github: {
        kind: "ok",
        assignedIssues: [
          {
            repo: "org/repo" as RepoFullName,
            number: 1,
            title: "Issue",
            url: "https://github.com/org/repo/issues/1",
            updatedAt: "",
          },
        ],
        reviewRequests: [],
        hasMore: true,
      },
    });
    expect(truncated).toContain(pendingCopy.moreInGithub);
  });
});

describe("/digest command", () => {
  it("toggles per-user opt-out with /digest off and /digest on and shows status", async () => {
    const bot = await makePendingBot();
    await bot.send("/digest");
    expect(bot.replies[0]?.text).toContain("activado");

    await bot.send("/digest off");
    expect(bot.replies[1]?.text).toBe(digestCopy.optedOut);
    expect(await bot.digestSettingsRepo.isUserOptedOut(TEAM, USER_ID)).toBe(true);

    await bot.send("/digest on");
    expect(bot.replies[2]?.text).toBe(digestCopy.optedIn);
    expect(await bot.digestSettingsRepo.isUserOptedOut(TEAM, USER_ID)).toBe(false);
  });

  it("restricts /digest schedule to admins and validates UTC hours", async () => {
    const memberBot = await makePendingBot({ role: "member" });
    await memberBot.send("/digest schedule 09:00");
    expect(memberBot.replies[0]?.text).toBe(digestCopy.adminOnly);

    const adminBot = await makePendingBot({ role: "admin" });
    await adminBot.send("/digest schedule 25:00");
    expect(adminBot.replies[0]?.text).toBe(digestCopy.invalidSchedule);

    await adminBot.send("/digest schedule 09:00");
    expect(adminBot.replies[1]?.text).toBe(digestCopy.scheduleSet(9));
    expect(await adminBot.digestSettingsRepo.getTeamSettings(TEAM)).toMatchObject({
      enabled: true,
      hourUtc: 9,
    });

    await adminBot.send("/digest schedule off");
    expect(adminBot.replies[2]?.text).toBe(digestCopy.scheduleOff);
    expect(await adminBot.digestSettingsRepo.getTeamSettings(TEAM)).toMatchObject({
      enabled: false,
    });
  });

  it("parseUtcHour accepts 0..23 with optional :00", () => {
    expect(parseUtcHour("0")).toBe(0);
    expect(parseUtcHour("09:00")).toBe(9);
    expect(parseUtcHour("23:00")).toBe(23);
    expect(parseUtcHour("24")).toBeNull();
    expect(parseUtcHour("09:30")).toBeNull();
    expect(parseUtcHour("abc")).toBeNull();
  });
});

describe("scheduled handler export", () => {
  it("exposes scheduled on default worker export and never throws on handler errors", async () => {
    expect(typeof worker.scheduled).toBe("function");
    const logger = fakeLogger();
    const handler = createScheduledHandler(() => {
      throw new Error("boom");
    }, logger);

    await expect(
      handler({ scheduledTime: Date.parse("2026-05-01T09:00:00Z") }, {} as Env),
    ).resolves.toBeUndefined();
    expect(logger.entries).toContainEqual(
      expect.objectContaining({
        event: "daily-digest-cron",
        outcome: "error",
        errorCode: "Error",
      }),
    );
  });
});
