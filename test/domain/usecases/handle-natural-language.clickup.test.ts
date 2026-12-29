import { describe, expect, it } from "vitest";
import { PublishFailedError, TrackerRateLimitedError } from "../../../src/domain/errors";
import { asMemberId, asMembershipId } from "../../../src/domain/ids";
import {
  handleNaturalLanguage,
  type HandleNaturalLanguageDeps,
} from "../../../src/domain/usecases/handle-natural-language";
import {
  fakeChatPublisher,
  fakeClock,
  fakeGithubOrgClaimRepo,
  fakeIntentClassifier,
  fakeMemberRepo,
  fakeMembershipRepo,
  fakeNlClassifyQuota,
  fakeNlConfirmationRepo,
  fakeProfileRepo,
  fakeRepoTopicLinkRepo,
  fakeTeamRepo,
} from "../../fakes";
import { fakeTaskTracker, fakeTrackerSettingsRepo, TEAM } from "../../support/clickup-bot";

const input = { chatId: -100, threadId: null, callerTelegramUserId: 42, classifiedText: "qué tengo pendiente" };

async function setup(options: { tracker?: ReturnType<typeof fakeTaskTracker>; publishFails?: boolean } = {}) {
  const teamRepo = fakeTeamRepo();
  await teamRepo.create({ id: TEAM, chatId: -100, dataTopicThreadId: null, createdAt: 0 });
  const memberRepo = fakeMemberRepo();
  const membershipRepo = fakeMembershipRepo(memberRepo);
  await memberRepo.upsert({ id: asMemberId("m-1"), telegramUserId: 42, createdAt: 0 });
  await membershipRepo.create(
    { id: asMembershipId("ms-1"), teamId: TEAM, memberId: asMemberId("m-1"), role: "member", joinedAt: 0 },
    {} as never,
  );
  const chatPublisher = fakeChatPublisher({ throws: options.publishFails });
  const tracker = options.tracker ?? fakeTaskTracker();
  const deps = {
    teamRepo,
    memberRepo,
    membershipRepo,
    chatPublisher,
    nlClassifyQuota: fakeNlClassifyQuota(),
    nlConfirmationRepo: fakeNlConfirmationRepo(),
    intentClassifier: fakeIntentClassifier(async () => ({ intent: "list_my_tasks", confidence: 0.9, slots: {} })),
    clock: fakeClock(),
    logger: { log: () => {} },
    nlModelPrimary: "@cf/test/model",
    taskTracker: tracker,
    trackerSettingsRepo: fakeTrackerSettingsRepo(),
    formatMyTasks: () => "MY TASKS",
    copy: {
      unknown: "unknown",
      tasksSentPrivately: "sent",
      openPrivateFirst: "open private",
      trackerErrors: { TrackerRateLimitedError: "slow down" },
    },
  } as unknown as HandleNaturalLanguageDeps;
  return { deps, chatPublisher, tracker };
}

describe("natural language: list my tasks", () => {
  it("delivers the list in private without any confirmation", async () => {
    const { deps, chatPublisher } = await setup();
    await expect(handleNaturalLanguage(input, deps)).resolves.toEqual({ kind: "reply", text: "sent" });
    expect(chatPublisher.posted).toEqual([{ chatId: 42, threadId: null, text: "MY TASKS" }]);
  });

  it("asks to open the private chat when the message cannot be delivered", async () => {
    const { deps } = await setup({ publishFails: true });
    await expect(handleNaturalLanguage(input, deps)).resolves.toEqual({ kind: "reply", text: "open private" });
  });

  it("maps tracker failures to their reply", async () => {
    const tracker = fakeTaskTracker({
      listWorkspaces: async () => {
        throw new TrackerRateLimitedError("limited");
      },
    });
    const { deps } = await setup({ tracker });
    await expect(handleNaturalLanguage(input, deps)).resolves.toEqual({ kind: "reply", text: "slow down" });
  });

  it("uses merged listMyPending when githubPendingSource and formatMyPending are wired", async () => {
    const { deps, chatPublisher } = await setup();
    const mergedDeps = {
      ...deps,
      profileRepo: fakeProfileRepo(),
      repoTopicLinkRepo: fakeRepoTopicLinkRepo(),
      githubOrgClaimRepo: fakeGithubOrgClaimRepo(),
      githubPendingSource: {
        listPendingForUser: async () => ({ assignedIssues: [], reviewRequests: [] }),
      },
      formatMyPending: () => "MERGED PENDING",
    } as unknown as HandleNaturalLanguageDeps;

    await expect(handleNaturalLanguage(input, mergedDeps)).resolves.toEqual({
      kind: "reply",
      text: "sent",
    });
    expect(chatPublisher.posted).toEqual([{ chatId: 42, threadId: null, text: "MERGED PENDING" }]);

    const failing = await setup({ publishFails: true });
    const failingMergedDeps = {
      ...failing.deps,
      profileRepo: fakeProfileRepo(),
      repoTopicLinkRepo: fakeRepoTopicLinkRepo(),
      githubOrgClaimRepo: fakeGithubOrgClaimRepo(),
      githubPendingSource: {
        listPendingForUser: async () => ({ assignedIssues: [], reviewRequests: [] }),
      },
      formatMyPending: () => "MERGED PENDING",
    } as unknown as HandleNaturalLanguageDeps;

    await expect(handleNaturalLanguage(input, failingMergedDeps)).resolves.toEqual({
      kind: "reply",
      text: "open private",
    });
  });
});
