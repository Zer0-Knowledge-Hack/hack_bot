import { describe, expect, it } from "vitest";
import { TrackerWriteUncertainError } from "../../../src/domain/errors";
import { asMemberId, asMembershipId } from "../../../src/domain/ids";
import {
  resolveNlConfirmation,
  type ResolveNlConfirmationDeps,
} from "../../../src/domain/usecases/resolve-nl-confirmation";
import {
  fakeChatPublisher,
  fakeClock,
  fakeMemberRepo,
  fakeMembershipRepo,
  fakeNlConfirmationRepo,
} from "../../fakes";
import { fakeTaskTracker, TEAM } from "../../support/clickup-bot";

async function setup(tracker = fakeTaskTracker()) {
  const memberRepo = fakeMemberRepo();
  const membershipRepo = fakeMembershipRepo(memberRepo);
  for (const [n, telegramUserId] of [[1, 42], [2, 43]] as const) {
    await memberRepo.upsert({ id: asMemberId(`m-${n}`), telegramUserId, createdAt: 0 });
    await membershipRepo.create(
      { id: asMembershipId(`ms-${n}`), teamId: TEAM, memberId: asMemberId(`m-${n}`), role: "member", joinedAt: 0 },
      {} as never,
    );
  }
  const clock = fakeClock();
  const nlConfirmationRepo = fakeNlConfirmationRepo();
  await nlConfirmationRepo.create({
    id: "c-1",
    teamId: TEAM,
    chatId: -100,
    threadId: null,
    actorMembershipId: asMembershipId("ms-1"),
    intent: "create_task",
    slots: { taskTitle: "Fix", listId: "5", listName: "Backlog" },
    confirmMessageId: 1,
    expiresAt: clock.now() + 1000,
    consumedAt: null,
    createdAt: clock.now(),
  });
  const deps = {
    memberRepo,
    membershipRepo,
    nlConfirmationRepo,
    chatPublisher: fakeChatPublisher(),
    clock,
    logger: { log: () => {} },
    taskTracker: tracker,
    copy: {
      busy: "busy",
      wrongActor: "wrong actor",
      executeFailed: "failed",
      errorReplies: { TrackerWriteUncertainError: "check ClickUp" },
    },
  } as unknown as ResolveNlConfirmationDeps;
  const confirm = (callerTelegramUserId = 42) =>
    resolveNlConfirmation({ chatId: -100, callerTelegramUserId, confirmationId: "c-1", action: "yes" }, deps);
  const creations = () => tracker.seen.filter((call) => call[0] === "createTask");
  return { confirm, creations, clock };
}

describe("confirming a ClickUp task", () => {
  it("creates it once, under the requester, and returns the link", async () => {
    const { confirm, creations } = await setup();
    await expect(confirm()).resolves.toEqual({
      kind: "reply",
      text: expect.stringContaining("https://app.clickup.com/t/new"),
    });
    await expect(confirm()).resolves.toEqual({ kind: "reply", text: "busy" });
    expect(creations()).toEqual([["createTask", 42, { listId: "5", name: "Fix" }]]);
  });

  it("refuses another person and an expired confirmation", async () => {
    const { confirm, creations, clock } = await setup();
    await expect(confirm(43)).resolves.toEqual({ kind: "reply", text: "wrong actor" });
    clock.advance(2000);
    await expect(confirm()).resolves.toEqual({ kind: "reply", text: "busy" });
    expect(creations()).toEqual([]);
  });

  it("asks to check ClickUp after an unanswered write and does not retry", async () => {
    const tracker = fakeTaskTracker({
      createTask: async () => {
        throw new TrackerWriteUncertainError("no answer");
      },
    });
    const { confirm, creations } = await setup(tracker);
    await expect(confirm()).resolves.toEqual({ kind: "reply", text: "check ClickUp" });
    await confirm();
    expect(creations()).toHaveLength(1);
  });
});
