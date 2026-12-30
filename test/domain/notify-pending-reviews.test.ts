import { describe, expect, it } from "vitest";
import { parseRepoFullName } from "../../src/domain/github";
import type { GithubEvent } from "../../src/domain/github";
import { asTeamId } from "../../src/domain/ids";
import {
  notifyPendingReviews,
  prepareReviewNotification,
  STALE_REVIEW_MAX_AGE_MS,
  remindStaleReviews,
  STALE_REVIEW_COOLDOWN_MS,
  STALE_REVIEW_THRESHOLD_MS,
} from "../../src/domain/usecases/notify-pending-reviews";
import {
  fakeChatPublisher,
  fakeClock,
  fakeGithubReviewerResolver,
  fakeLogger,
  fakeReviewNotificationRepo,
} from "../fakes";

const teamId = asTeamId("team-1");
const repo = parseRepoFullName("octocat/hello-world")!;
const HOUR_MS = 60 * 60 * 1000;

function makePrEvent(overrides: Partial<GithubEvent> = {}): GithubEvent {
  return {
    org: "octocat",
    repo,
    kind: "pull_request",
    action: "review_requested",
    number: 42,
    title: "Add review notifications",
    url: "https://github.com/octocat/hello-world/pull/42",
    actor: "author-user",
    reviewer: "alice",
    headSha: "sha-111",
    draft: false,
    ...overrides,
  };
}

function makeDeps(startMs = 1_700_000_000_000) {
  const clock = fakeClock(startMs);
  const reviewNotificationRepo = fakeReviewNotificationRepo();
  const githubReviewerResolver = fakeGithubReviewerResolver([
    { teamId, githubLogin: "alice", telegramUserId: 1001 },
    { teamId, githubLogin: "bob", telegramUserId: 1002 },
  ]);
  const chatPublisher = fakeChatPublisher();
  const logger = fakeLogger();
  return {
    clock,
    reviewNotificationRepo,
    githubReviewerResolver,
    chatPublisher,
    logger,
  };
}

describe("notifyPendingReviews", () => {
  it("persists tracking row and sends immediate DM on review_requested for non-draft PR", async () => {
    const deps = makeDeps();

    const result = await notifyPendingReviews(teamId, makePrEvent(), deps);

    expect(result).toEqual({ kind: "notified", count: 1 });
    expect(deps.chatPublisher.posted).toHaveLength(1);
    expect(deps.chatPublisher.posted[0]).toMatchObject({
      chatId: 1001,
      threadId: null,
    });
    expect(deps.chatPublisher.posted[0]?.text).toContain("octocat/hello-world #42");
    expect(deps.chatPublisher.posted[0]?.text).toContain("Add review notifications");
    expect(deps.reviewNotificationRepo.rows).toHaveLength(1);
    expect(deps.reviewNotificationRepo.rows[0]).toMatchObject({
      teamId,
      repo,
      prNumber: 42,
      headSha: "sha-111",
      reviewerLogin: "alice",
      isDraft: false,
      state: "pending",
      requestedAt: deps.clock.now(),
      lastNotifiedAt: deps.clock.now(),
    });
  });

  it("tracks draft PR review_requested without sending a DM", async () => {
    const deps = makeDeps();

    const result = await notifyPendingReviews(
      teamId,
      makePrEvent({ draft: true }),
      deps,
    );

    expect(result).toEqual({ kind: "tracked-draft" });
    expect(deps.chatPublisher.posted).toHaveLength(0);
    expect(deps.reviewNotificationRepo.rows[0]).toMatchObject({
      reviewerLogin: "alice",
      isDraft: true,
      state: "pending",
      lastNotifiedAt: null,
    });
  });

  it("tracks unmapped reviewer without sending a DM", async () => {
    const deps = makeDeps();

    const result = await notifyPendingReviews(
      teamId,
      makePrEvent({ reviewer: "external-user" }),
      deps,
    );

    expect(result).toEqual({ kind: "unmapped-reviewer" });
    expect(deps.chatPublisher.posted).toHaveLength(0);
    expect(deps.reviewNotificationRepo.rows).toHaveLength(1);
    expect(deps.reviewNotificationRepo.rows[0]?.lastNotifiedAt).toBeNull();
  });

  it("updates headSha on synchronize without sending a DM", async () => {
    const deps = makeDeps();
    await notifyPendingReviews(teamId, makePrEvent({ headSha: "sha-111" }), deps);
    deps.clock.advance(5 * 60 * 1000);

    const result = await notifyPendingReviews(
      teamId,
      makePrEvent({ action: "synchronize", headSha: "sha-222", reviewer: undefined }),
      deps,
    );

    expect(result).toEqual({ kind: "updated" });
    expect(deps.chatPublisher.posted).toHaveLength(1); // Only the initial DM
    expect(deps.reviewNotificationRepo.rows[0]?.headSha).toBe("sha-222");
    expect(deps.reviewNotificationRepo.rows[0]?.updatedAt).toBe(deps.clock.now());
  });

  it("handles converted_to_draft and ready_for_review, notifying only unnotified reviewers", async () => {
    const deps = makeDeps();
    // Alice requested while ready -> notified immediately
    await notifyPendingReviews(
      teamId,
      makePrEvent({ reviewer: "alice", draft: false }),
      deps,
    );
    expect(deps.chatPublisher.posted).toHaveLength(1);

    // PR converted to draft
    deps.clock.advance(HOUR_MS);
    const toDraft = await notifyPendingReviews(
      teamId,
      makePrEvent({ action: "converted_to_draft", draft: true, reviewer: undefined }),
      deps,
    );
    expect(toDraft).toEqual({ kind: "updated" });
    expect(deps.reviewNotificationRepo.rows[0]?.isDraft).toBe(true);

    // Bob requested while draft -> tracked, not notified yet
    await notifyPendingReviews(
      teamId,
      makePrEvent({ reviewer: "bob", draft: true }),
      deps,
    );
    expect(deps.chatPublisher.posted).toHaveLength(1);

    // PR becomes ready_for_review -> only Bob is notified (Alice was already notified)
    deps.clock.advance(HOUR_MS);
    const ready = await notifyPendingReviews(
      teamId,
      makePrEvent({ action: "ready_for_review", draft: false, reviewer: undefined }),
      deps,
    );
    expect(ready).toEqual({ kind: "notified", count: 1 });
    expect(deps.chatPublisher.posted).toHaveLength(2);
    expect(deps.chatPublisher.posted[1]?.chatId).toBe(1002);
    expect(deps.reviewNotificationRepo.rows.every((r) => !r.isDraft)).toBe(true);
    expect(
      deps.reviewNotificationRepo.rows.find((r) => r.reviewerLogin === "bob")?.lastNotifiedAt,
    ).toBe(deps.clock.now());
  });

  it("marks single reviewer resolved on review_request_removed", async () => {
    const deps = makeDeps();
    await notifyPendingReviews(teamId, makePrEvent({ reviewer: "alice" }), deps);
    await notifyPendingReviews(teamId, makePrEvent({ reviewer: "bob" }), deps);

    const result = await notifyPendingReviews(
      teamId,
      makePrEvent({ action: "review_request_removed", reviewer: "alice" }),
      deps,
    );

    expect(result).toEqual({ kind: "resolved" });
    expect(
      deps.reviewNotificationRepo.rows.find((r) => r.reviewerLogin === "alice")?.state,
    ).toBe("resolved");
    expect(
      deps.reviewNotificationRepo.rows.find((r) => r.reviewerLogin === "bob")?.state,
    ).toBe("pending");
  });

  it.each(["closed", "merged"] as const)(
    "marks all pending rows closed on pull_request:%s",
    async (action) => {
      const deps = makeDeps();
      await notifyPendingReviews(teamId, makePrEvent({ reviewer: "alice" }), deps);
      await notifyPendingReviews(teamId, makePrEvent({ reviewer: "bob" }), deps);

      const result = await notifyPendingReviews(
        teamId,
        makePrEvent({ action, reviewer: undefined }),
        deps,
      );

      expect(result).toEqual({ kind: "closed" });
      expect(deps.reviewNotificationRepo.rows.every((r) => r.state === "closed")).toBe(true);
    },
  );

  it("returns send-failed without throwing when DM delivery fails", async () => {
    const deps = makeDeps();
    const failingDeps = {
      ...deps,
      chatPublisher: fakeChatPublisher({ throws: true, failureClass: "rate-limited" }),
    };

    const result = await notifyPendingReviews(teamId, makePrEvent(), failingDeps);

    expect(result).toEqual({ kind: "send-failed", failureClass: "rate-limited" });
    expect(deps.reviewNotificationRepo.rows[0]?.lastNotifiedAt).toBeNull();
  });

  it("ignores team review requests (reviewerIsTeam: true) without tracking or sending DM", async () => {
    const deps = makeDeps();

    const result = await notifyPendingReviews(
      teamId,
      makePrEvent({ reviewer: "alice", reviewerIsTeam: true }),
      deps,
    );

    expect(result).toEqual({ kind: "ignored" });
    expect(deps.reviewNotificationRepo.rows).toHaveLength(0);
    expect(deps.chatPublisher.posted).toHaveLength(0);
  });

  it("ignores team review_request_removed (reviewerIsTeam: true) without resolving an individual reviewer", async () => {
    const deps = makeDeps();
    await notifyPendingReviews(teamId, makePrEvent({ reviewer: "alice" }), deps);

    const result = await notifyPendingReviews(
      teamId,
      makePrEvent({
        action: "review_request_removed",
        reviewer: "alice",
        reviewerIsTeam: true,
      }),
      deps,
    );

    expect(result).toEqual({ kind: "ignored" });
    expect(deps.reviewNotificationRepo.rows[0]?.state).toBe("pending");
  });

  it("marks reviewer resolved when pull_request_review:submitted arrives", async () => {
    const deps = makeDeps();
    await notifyPendingReviews(teamId, makePrEvent({ reviewer: "alice" }), deps);
    await notifyPendingReviews(teamId, makePrEvent({ reviewer: "bob" }), deps);

    const result = await notifyPendingReviews(
      teamId,
      makePrEvent({
        kind: "pull_request_review",
        action: "submitted",
        reviewer: "alice",
      }),
      deps,
    );

    expect(result).toEqual({ kind: "resolved" });
    expect(
      deps.reviewNotificationRepo.rows.find((r) => r.reviewerLogin === "alice")?.state,
    ).toBe("resolved");
    expect(
      deps.reviewNotificationRepo.rows.find((r) => r.reviewerLogin === "bob")?.state,
    ).toBe("pending");
  });

  it("restores closed rows to pending on reopened while keeping resolved rows resolved", async () => {
    const deps = makeDeps();
    await notifyPendingReviews(teamId, makePrEvent({ reviewer: "alice" }), deps);
    await notifyPendingReviews(teamId, makePrEvent({ reviewer: "bob" }), deps);
    // Alice submits review (resolved), then PR is closed (bob becomes closed)
    await notifyPendingReviews(
      teamId,
      makePrEvent({ kind: "pull_request_review", action: "submitted", reviewer: "alice" }),
      deps,
    );
    await notifyPendingReviews(
      teamId,
      makePrEvent({ action: "closed", reviewer: undefined }),
      deps,
    );

    deps.clock.advance(48 * HOUR_MS);
    const result = await notifyPendingReviews(
      teamId,
      makePrEvent({ action: "reopened", headSha: "sha-reopened", draft: false, reviewer: undefined }),
      deps,
    );

    expect(result).toEqual({ kind: "updated" });
    const alice = deps.reviewNotificationRepo.rows.find((r) => r.reviewerLogin === "alice");
    const bob = deps.reviewNotificationRepo.rows.find((r) => r.reviewerLogin === "bob");
    expect(alice?.state).toBe("resolved");
    expect(bob).toMatchObject({
      state: "pending",
      headSha: "sha-reopened",
      isDraft: false,
      requestedAt: deps.clock.now(),
    });
  });

  it("resets requestedAt and lastNotifiedAt on draft -> ready so draft time does not count toward 24h stale threshold", async () => {
    const deps = makeDeps();
    // Alice notified when PR is initially ready
    await notifyPendingReviews(teamId, makePrEvent({ reviewer: "alice", draft: false }), deps);
    // PR converted to draft and sits in draft for 48 hours
    deps.clock.advance(HOUR_MS);
    await notifyPendingReviews(
      teamId,
      makePrEvent({ action: "converted_to_draft", draft: true, reviewer: undefined }),
      deps,
    );
    deps.clock.advance(48 * HOUR_MS);
    await notifyPendingReviews(
      teamId,
      makePrEvent({ action: "ready_for_review", draft: false, reviewer: undefined }),
      deps,
    );

    // Immediately after becoming ready: NOT stale
    const rightAfterReady = await remindStaleReviews(deps);
    expect(rightAfterReady).toEqual({ checked: 0, sent: 0, skippedUnmapped: 0, failed: 0 });

    // 24h after becoming ready: NOW stale
    deps.clock.advance(STALE_REVIEW_THRESHOLD_MS);
    const after24h = await remindStaleReviews(deps);
    expect(after24h).toEqual({ checked: 1, sent: 1, skippedUnmapped: 0, failed: 0 });
  });
});

describe("remindStaleReviews", () => {
  it("sends a reminder once a pending non-draft review is >= 24h old and respects 24h cooldown", async () => {
    const deps = makeDeps();
    await notifyPendingReviews(teamId, makePrEvent({ reviewer: "alice" }), deps);
    expect(deps.chatPublisher.posted).toHaveLength(1);

    // 23h later: not stale yet
    deps.clock.advance(23 * HOUR_MS);
    const tooEarly = await remindStaleReviews(deps);
    expect(tooEarly).toEqual({ checked: 0, sent: 0, skippedUnmapped: 0, failed: 0 });
    expect(deps.chatPublisher.posted).toHaveLength(1);

    // 24h after request: stale and cooldown elapsed -> reminder sent
    deps.clock.advance(1 * HOUR_MS);
    const firstReminder = await remindStaleReviews(deps);
    expect(firstReminder).toEqual({ checked: 1, sent: 1, skippedUnmapped: 0, failed: 0 });
    expect(deps.chatPublisher.posted).toHaveLength(2);
    expect(deps.chatPublisher.posted[1]).toMatchObject({ chatId: 1001, threadId: null });
    expect(deps.chatPublisher.posted[1]?.text).toContain("24h");
    expect(deps.chatPublisher.posted[1]?.text).toContain("octocat/hello-world #42");

    // 12h later: within 24h cooldown -> deduplicated, no second reminder
    deps.clock.advance(12 * HOUR_MS);
    const inCooldown = await remindStaleReviews(deps);
    expect(inCooldown).toEqual({ checked: 0, sent: 0, skippedUnmapped: 0, failed: 0 });
    expect(deps.chatPublisher.posted).toHaveLength(2);

    // Another 12h later (24h since last reminder): sends second reminder
    deps.clock.advance(12 * HOUR_MS);
    const secondReminder = await remindStaleReviews(deps);
    expect(secondReminder).toEqual({ checked: 1, sent: 1, skippedUnmapped: 0, failed: 0 });
    expect(deps.chatPublisher.posted).toHaveLength(3);
    expect(deps.chatPublisher.posted[2]?.text).toContain("48h");
  });

  it("never reminds for draft, resolved, or closed PRs", async () => {
    const deps = makeDeps();
    await notifyPendingReviews(
      teamId,
      makePrEvent({ number: 1, reviewer: "alice", draft: true }),
      deps,
    );
    await notifyPendingReviews(
      teamId,
      makePrEvent({ number: 2, reviewer: "alice", draft: false }),
      deps,
    );
    await notifyPendingReviews(
      teamId,
      makePrEvent({ number: 2, action: "review_request_removed", reviewer: "alice" }),
      deps,
    );
    await notifyPendingReviews(
      teamId,
      makePrEvent({ number: 3, reviewer: "bob", draft: false }),
      deps,
    );
    await notifyPendingReviews(
      teamId,
      makePrEvent({ number: 3, action: "merged", reviewer: undefined }),
      deps,
    );

    deps.clock.advance(STALE_REVIEW_THRESHOLD_MS + STALE_REVIEW_COOLDOWN_MS);
    const result = await remindStaleReviews(deps);

    expect(result).toEqual({ checked: 0, sent: 0, skippedUnmapped: 0, failed: 0 });
  });

  it("logs and continues when a stale reminder DM fails to send", async () => {
    const deps = makeDeps();
    await notifyPendingReviews(teamId, makePrEvent({ reviewer: "alice" }), deps);
    deps.clock.advance(STALE_REVIEW_THRESHOLD_MS);

    const failingDeps = {
      ...deps,
      chatPublisher: fakeChatPublisher({ throws: true, failureClass: "rate-limited" }),
    };
    const result = await remindStaleReviews(failingDeps);

    expect(result).toEqual({ checked: 1, sent: 0, skippedUnmapped: 0, failed: 1 });
    expect(deps.logger.entries).toEqual([
      {
        event: "stale-review-reminder",
        teamId,
        outcome: "error",
        errorCode: "PublishFailed",
        reason: "rate-limited",
      },
    ]);
  });

  it("isolates non-PublishFailedError exceptions per row so remaining reminders still send", async () => {
    const deps = makeDeps();
    await notifyPendingReviews(teamId, makePrEvent({ reviewer: "alice" }), deps);
    await notifyPendingReviews(teamId, makePrEvent({ reviewer: "bob" }), deps);
    deps.clock.advance(STALE_REVIEW_THRESHOLD_MS);

    const flakyResolver = {
      findTelegramUserIdByGithubLogin: async (tId: typeof teamId, login: string) => {
        if (login === "alice") throw new Error("D1 transient error");
        return deps.githubReviewerResolver.findTelegramUserIdByGithubLogin(tId, login);
      },
    };

    const result = await remindStaleReviews({
      ...deps,
      githubReviewerResolver: flakyResolver,
    });

    expect(result).toEqual({ checked: 2, sent: 1, skippedUnmapped: 0, failed: 1 });
    expect(deps.chatPublisher.posted.at(-1)?.chatId).toBe(1002);
    expect(deps.logger.entries).toEqual([
      {
        event: "stale-review-reminder",
        teamId,
        outcome: "error",
        errorCode: "Error",
      },
    ]);
  });
});

describe("review follow-up cases", () => {
  const stateSource = (state: { open?: boolean; draft?: boolean; reviewers?: string[] }) => ({
    getReviewState: async () => ({ open: true, draft: false, reviewers: ["alice"], ...state }),
  });

  it("writes the tracking row before the DM is delivered", async () => {
    const deps = makeDeps();

    const deliver = await prepareReviewNotification(teamId, makePrEvent(), deps);
    expect(deps.reviewNotificationRepo.rows).toHaveLength(1);
    expect(deps.chatPublisher.posted).toHaveLength(0);

    await deliver();
    expect(deps.chatPublisher.posted).toHaveLength(1);
  });

  it.each(["review_requested", "ready_for_review"] as const)(
    "starts the cooldown when Telegram rejects the DM on %s",
    async (action) => {
      const deps = makeDeps();
      if (action === "ready_for_review") {
        await notifyPendingReviews(teamId, makePrEvent({ draft: true }), deps);
      }
      await notifyPendingReviews(teamId, makePrEvent({ action }), {
        ...deps,
        chatPublisher: fakeChatPublisher({ throws: true, failureClass: "rejected" }),
      });

      expect(deps.reviewNotificationRepo.rows[0]?.lastNotifiedAt).toBe(deps.clock.now());
    },
  );

  it("does not retry a rejected reminder before the cooldown ends", async () => {
    const deps = makeDeps();
    await notifyPendingReviews(teamId, makePrEvent(), deps);
    deps.clock.advance(STALE_REVIEW_THRESHOLD_MS);
    const blocked = {
      ...deps,
      chatPublisher: fakeChatPublisher({ throws: true, failureClass: "rejected" }),
    };

    expect((await remindStaleReviews(blocked)).failed).toBe(1);
    deps.clock.advance(HOUR_MS);
    expect((await remindStaleReviews(blocked)).checked).toBe(0);
  });

  it.each([
    ["the review is no longer requested", { reviewers: [] }, "resolved"],
    ["the PR is closed", { open: false }, "closed"],
    ["the PR is a draft", { draft: true }, "pending"],
  ])("does not remind when %s on GitHub", async (_name, state, expected) => {
    const deps = makeDeps();
    await notifyPendingReviews(teamId, makePrEvent(), deps);
    deps.clock.advance(STALE_REVIEW_THRESHOLD_MS);

    const result = await remindStaleReviews({ ...deps, reviewStateSource: stateSource(state) });

    expect(result.sent).toBe(0);
    expect(deps.chatPublisher.posted).toHaveLength(1);
    expect(deps.reviewNotificationRepo.rows[0]?.state).toBe(expected);
  });

  it("reminds when GitHub confirms the review is still requested", async () => {
    const deps = makeDeps();
    await notifyPendingReviews(teamId, makePrEvent(), deps);
    deps.clock.advance(STALE_REVIEW_THRESHOLD_MS);

    const result = await remindStaleReviews({ ...deps, reviewStateSource: stateSource({}) });

    expect(result.sent).toBe(1);
  });

  it("stops reminding after the maximum age", async () => {
    const deps = makeDeps();
    await notifyPendingReviews(teamId, makePrEvent(), deps);
    deps.clock.advance(STALE_REVIEW_MAX_AGE_MS + HOUR_MS);

    expect((await remindStaleReviews(deps)).sent).toBe(0);
  });

  it("keeps a request removed while closed from coming back on reopen", async () => {
    const deps = makeDeps();
    await notifyPendingReviews(teamId, makePrEvent(), deps);
    await notifyPendingReviews(teamId, makePrEvent({ action: "closed" }), deps);
    await notifyPendingReviews(teamId, makePrEvent({ action: "review_request_removed" }), deps);
    await notifyPendingReviews(teamId, makePrEvent({ action: "reopened" }), deps);

    expect(deps.reviewNotificationRepo.rows[0]?.state).toBe("resolved");
  });

  it("sends the pending DM when a PR requested as draft is reopened as ready", async () => {
    const deps = makeDeps();
    await notifyPendingReviews(teamId, makePrEvent({ draft: true }), deps);
    await notifyPendingReviews(teamId, makePrEvent({ action: "closed", draft: true }), deps);

    await notifyPendingReviews(teamId, makePrEvent({ action: "reopened" }), deps);

    expect(deps.chatPublisher.posted).toHaveLength(1);
  });

  it("does not repeat the DM when review_requested is redelivered", async () => {
    const deps = makeDeps();
    await notifyPendingReviews(teamId, makePrEvent(), deps);
    const requestedAt = deps.clock.now();
    deps.clock.advance(HOUR_MS);

    await notifyPendingReviews(teamId, makePrEvent(), deps);

    expect(deps.chatPublisher.posted).toHaveLength(1);
    expect(deps.reviewNotificationRepo.rows[0]?.requestedAt).toBe(requestedAt);
  });
});
