import { describe, expect, it } from "vitest";
import { GithubUnavailableError, PublishFailedError } from "../../../src/domain/errors";
import type { RepoFullName } from "../../../src/domain/github";
import { asMemberId, asMembershipId, asTeamId } from "../../../src/domain/ids";
import type {
  DigestSettingsRepo,
  GithubPendingSource,
  TeamDigestSettings,
  TeamMemberRecipient,
} from "../../../src/domain/ports";
import { runDailyDigest } from "../../../src/domain/usecases/run-daily-digest";
import {
  fakeChatPublisher,
  fakeGithubOrgClaimRepo,
  fakeLogger,
  fakeMemberRepo,
  fakeMembershipRepo,
  fakeProfileRepo,
  fakeRepoTopicLinkRepo,
} from "../../fakes";
import { formatDailyDigest } from "../../../src/adapters/telegram/pending-format";

const TEAM = asTeamId("team-digest");

function fakeDigestRepo(
  teamSettings: TeamDigestSettings[],
  recipients: TeamMemberRecipient[],
  optedOut: Set<number> = new Set(),
): DigestSettingsRepo {
  const deliveries = new Set<string>();
  return {
    getTeamSettings: async (id) => teamSettings.find((t) => t.teamId === id) ?? null,
    upsertTeamSettings: async () => {},
    listEnabledTeamsForHour: async (hourUtc) =>
      teamSettings.filter((t) => t.enabled && t.hourUtc === hourUtc),
    isUserOptedOut: async (_teamId, userId) => optedOut.has(userId),
    setUserOptOut: async (_teamId, userId, flag) => {
      if (flag) optedOut.add(userId);
      else optedOut.delete(userId);
    },
    listOptedOutUserIds: async () => new Set(optedOut),
    listTeamRecipients: async () => recipients,
    claimDailyDelivery: async (teamId, userId, utcDay) => {
      const key = `${teamId}:${userId}:${utcDay}`;
      if (deliveries.has(key)) return false;
      deliveries.add(key);
      return true;
    },
  };
}

describe("runDailyDigest", () => {
  async function seedUsers(users: Array<{ id: number; gh?: string }>) {
    const memberRepo = fakeMemberRepo();
    const membershipRepo = fakeMembershipRepo(memberRepo);
    const profileRepo = fakeProfileRepo();
    const repoTopicLinkRepo = fakeRepoTopicLinkRepo();
    const githubOrgClaimRepo = fakeGithubOrgClaimRepo();
    githubOrgClaimRepo.rows.push({ teamId: TEAM, orgLogin: "org" });
    await repoTopicLinkRepo.upsert(TEAM, {
      teamId: TEAM,
      repoFullName: "org/app" as RepoFullName,
      orgLogin: "org",
      threadId: 1,
      createdAt: 0,
      updatedAt: 0,
    });

    const recipients: TeamMemberRecipient[] = [];
    for (const u of users) {
      const mId = asMemberId(`m-${u.id}`);
      const msId = asMembershipId(`ms-${u.id}`);
      await memberRepo.upsert({ id: mId, telegramUserId: u.id, createdAt: 0 });
      await membershipRepo.create(
        { id: msId, teamId: TEAM, memberId: mId, role: "member", joinedAt: 0 },
        {} as never,
      );
      if (u.gh) {
        await profileRepo.upsertField(
          TEAM,
          {
            teamId: TEAM,
            membershipId: msId,
            field: "github_username",
            value: u.gh,
            keyVersion: null,
            updatedAt: 0,
          },
          msId,
          {} as never,
        );
      }
      recipients.push({ membershipId: msId, memberId: mId, telegramUserId: u.id });
    }
    return {
      memberRepo,
      membershipRepo,
      profileRepo,
      repoTopicLinkRepo,
      githubOrgClaimRepo,
      recipients,
    };
  }

  it("sends daily DMs only at matching UTC hour, skips opted-out/empty users, and enforces daily idempotency", async () => {
    const {
      memberRepo,
      membershipRepo,
      profileRepo,
      repoTopicLinkRepo,
      githubOrgClaimRepo,
      recipients,
    } = await seedUsers([
        { id: 101, gh: "alice" }, // has items -> should receive
        { id: 102, gh: "bob" }, // opted out -> skip
        { id: 103, gh: "carol" }, // no pending items -> skip
      ]);

    const digestSettingsRepo = fakeDigestRepo(
      [{ teamId: TEAM, enabled: true, hourUtc: 9, updatedAt: 0 }],
      recipients,
      new Set([102]),
    );

    const githubPendingSource: GithubPendingSource = {
      async listPendingForUser(login) {
        if (login === "alice") {
          return {
            assignedIssues: [
              {
                repo: "org/app" as RepoFullName,
                number: 5,
                title: "Fix bug",
                url: "https://github.com/org/app/issues/5",
                updatedAt: "",
              },
            ],
            reviewRequests: [],
          };
        }
        return { assignedIssues: [], reviewRequests: [] };
      },
    };

    const chatPublisher = fakeChatPublisher();
    const logger = fakeLogger();
    const deps = {
      digestSettingsRepo,
      memberRepo,
      membershipRepo,
      profileRepo,
      repoTopicLinkRepo,
      githubOrgClaimRepo,
      githubPendingSource,
      chatPublisher,
      logger,
      formatDigest: formatDailyDigest,
    };

    // Wrong UTC hour (08:00 UTC) -> nothing sent
    const wrongHour = await runDailyDigest(
      { nowMs: Date.parse("2026-05-01T08:00:00Z") },
      deps,
    );
    expect(wrongHour.teamsChecked).toBe(0);
    expect(chatPublisher.posted).toHaveLength(0);

    // Matching UTC hour (09:00 UTC) -> sends only to alice
    const first = await runDailyDigest(
      { nowMs: Date.parse("2026-05-01T09:00:00Z") },
      deps,
    );
    expect(first).toEqual({
      teamsChecked: 1,
      sent: 1,
      skippedOptOut: 1,
      skippedEmpty: 1,
      skippedAlreadySent: 0,
      failed: 0,
    });
    expect(chatPublisher.posted).toHaveLength(1);
    expect(chatPublisher.posted[0]?.chatId).toBe(101);
    expect(chatPublisher.posted[0]?.text).toContain("org/app#5");

    // Re-running on same UTC day -> idempotent skip
    const second = await runDailyDigest(
      { nowMs: Date.parse("2026-05-01T09:05:00Z") },
      deps,
    );
    expect(second.skippedAlreadySent).toBe(1);
    expect(second.sent).toBe(0);
    expect(chatPublisher.posted).toHaveLength(1);
  });

  it("continues sending to other members when one user's DM publish fails", async () => {
    const {
      memberRepo,
      membershipRepo,
      profileRepo,
      repoTopicLinkRepo,
      githubOrgClaimRepo,
      recipients,
    } = await seedUsers([
        { id: 201, gh: "alice" },
        { id: 202, gh: "bob" },
      ]);

    const digestSettingsRepo = fakeDigestRepo(
      [{ teamId: TEAM, enabled: true, hourUtc: 10, updatedAt: 0 }],
      recipients,
    );
    const githubPendingSource: GithubPendingSource = {
      async listPendingForUser() {
        return {
          assignedIssues: [
            {
              repo: "org/app" as RepoFullName,
              number: 1,
              title: "Task",
              url: "https://github.com/org/app/issues/1",
              updatedAt: "",
            },
          ],
          reviewRequests: [],
        };
      },
    };

    const delivered: number[] = [];
    const chatPublisher = {
      ...fakeChatPublisher(),
      async post(chatId: number) {
        if (chatId === 201) {
          throw new PublishFailedError("blocked", "rejected");
        }
        delivered.push(chatId);
        return 1;
      },
    };
    const logger = fakeLogger();

    const summary = await runDailyDigest(
      { nowMs: Date.parse("2026-05-01T10:00:00Z") },
      {
        digestSettingsRepo,
        memberRepo,
        membershipRepo,
        profileRepo,
        repoTopicLinkRepo,
        githubOrgClaimRepo,
        githubPendingSource,
        chatPublisher,
        logger,
        formatDigest: formatDailyDigest,
      },
    );

    expect(summary.failed).toBe(1);
    expect(summary.sent).toBe(1);
    expect(delivered).toEqual([202]);
    expect(logger.entries).toContainEqual(
      expect.objectContaining({
        event: "daily-digest-send",
        outcome: "error",
        errorCode: "PublishFailedError",
        reason: "rejected",
      }),
    );
  });

  it("isolates per-team D1 errors and per-recipient claimDailyDelivery errors, and counts unavailable sources as failed", async () => {
    const teamBad = asTeamId("team-bad");
    const {
      memberRepo,
      membershipRepo,
      profileRepo,
      repoTopicLinkRepo,
      githubOrgClaimRepo,
      recipients,
    } = await seedUsers([
      { id: 301, gh: "alice" },
      { id: 302, gh: "bob" },
    ]);

    const baseRepo = fakeDigestRepo(
      [
        { teamId: teamBad, enabled: true, hourUtc: 11, updatedAt: 0 },
        { teamId: TEAM, enabled: true, hourUtc: 11, updatedAt: 0 },
      ],
      recipients,
    );

    const flakyRepo: DigestSettingsRepo = {
      ...baseRepo,
      async listTeamRecipients(teamId) {
        if (teamId === teamBad) throw new Error("D1 read failed");
        return baseRepo.listTeamRecipients(teamId);
      },
      async claimDailyDelivery(teamId, userId, utcDay, now) {
        if (userId === 301) throw new Error("D1 claim failed");
        return baseRepo.claimDailyDelivery(teamId, userId, utcDay, now);
      },
    };

    let batchCalls = 0;
    const githubPendingSource: GithubPendingSource = {
      async listPendingForUser() {
        throw new Error("should use batch listPendingForUsers");
      },
      async listPendingForUsers(logins) {
        batchCalls += 1;
        const map = new Map();
        for (const l of logins) {
          map.set(l.toLowerCase(), {
            assignedIssues: [
              {
                repo: "org/app" as RepoFullName,
                number: 9,
                title: "Item",
                url: "https://github.com/org/app/issues/9",
                updatedAt: "",
              },
            ],
            reviewRequests: [],
          });
        }
        return map;
      },
    };

    const chatPublisher = fakeChatPublisher();
    const logger = fakeLogger();
    const summary = await runDailyDigest(
      { nowMs: Date.parse("2026-05-01T11:00:00Z") },
      {
        digestSettingsRepo: flakyRepo,
        memberRepo,
        membershipRepo,
        profileRepo,
        repoTopicLinkRepo,
        githubOrgClaimRepo,
        githubPendingSource,
        chatPublisher,
        logger,
        formatDigest: formatDailyDigest,
      },
    );

    expect(batchCalls).toBe(1);
    expect(summary.teamsChecked).toBe(2);
    expect(summary.failed).toBe(2); // 1 team D1 error + 1 claim error
    expect(summary.sent).toBe(1); // bob still succeeded
    expect(chatPublisher.posted.map((p) => p.chatId)).toEqual([302]);

    // Unavailable GitHub source must count as failed, NOT skippedEmpty
    const unavailableGithub: GithubPendingSource = {
      async listPendingForUser() {
        throw new GithubUnavailableError("down", "network");
      },
    };
    const failSummary = await runDailyDigest(
      { nowMs: Date.parse("2026-05-02T11:00:00Z") },
      {
        digestSettingsRepo: fakeDigestRepo(
          [{ teamId: TEAM, enabled: true, hourUtc: 11, updatedAt: 0 }],
          [recipients[0]!],
        ),
        memberRepo,
        membershipRepo,
        profileRepo,
        repoTopicLinkRepo,
        githubOrgClaimRepo,
        githubPendingSource: unavailableGithub,
        chatPublisher: fakeChatPublisher(),
        logger: fakeLogger(),
        formatDigest: formatDailyDigest,
      },
    );
    expect(failSummary.failed).toBe(1);
    expect(failSummary.skippedEmpty).toBe(0);

    // When batch fetch is truncated (hasMore: true) and a user has 0 items in the
    // batch window, runDailyDigest falls back to listPendingForUser so items beyond
    // the batch window are still delivered.
    let fallbackCalls = 0;
    const truncatedBatchSource: GithubPendingSource = {
      async listPendingForUsers() {
        return new Map([
          ["alice", { assignedIssues: [], reviewRequests: [], hasMore: true }],
        ]);
      },
      async listPendingForUser(login) {
        fallbackCalls += 1;
        expect(login).toBe("alice");
        return {
          assignedIssues: [
            {
              repo: "org/app" as RepoFullName,
              number: 501,
              title: "Beyond page cap",
              url: "https://github.com/org/app/issues/501",
              updatedAt: "",
            },
          ],
          reviewRequests: [],
        };
      },
    };
    const fallbackPublisher = fakeChatPublisher();
    const fallbackSummary = await runDailyDigest(
      { nowMs: Date.parse("2026-05-03T11:00:00Z") },
      {
        digestSettingsRepo: fakeDigestRepo(
          [{ teamId: TEAM, enabled: true, hourUtc: 11, updatedAt: 0 }],
          [recipients[0]!],
        ),
        memberRepo,
        membershipRepo,
        profileRepo,
        repoTopicLinkRepo,
        githubOrgClaimRepo,
        githubPendingSource: truncatedBatchSource,
        chatPublisher: fallbackPublisher,
        logger: fakeLogger(),
        formatDigest: formatDailyDigest,
      },
    );
    expect(fallbackCalls).toBe(1);
    expect(fallbackSummary.sent).toBe(1);
    expect(fallbackPublisher.posted[0]?.text).toContain("org/app#501");

    // If a truncated result still has 0 items even after per-user lookup, count as
    // failed rather than silently skipping as empty.
    const truncatedEmptySource: GithubPendingSource = {
      async listPendingForUser() {
        return { assignedIssues: [], reviewRequests: [], hasMore: true };
      },
    };
    const truncatedEmptySummary = await runDailyDigest(
      { nowMs: Date.parse("2026-05-04T11:00:00Z") },
      {
        digestSettingsRepo: fakeDigestRepo(
          [{ teamId: TEAM, enabled: true, hourUtc: 11, updatedAt: 0 }],
          [recipients[0]!],
        ),
        memberRepo,
        membershipRepo,
        profileRepo,
        repoTopicLinkRepo,
        githubOrgClaimRepo,
        githubPendingSource: truncatedEmptySource,
        chatPublisher: fakeChatPublisher(),
        logger: fakeLogger(),
        formatDigest: formatDailyDigest,
      },
    );
    expect(truncatedEmptySummary.failed).toBe(1);
    expect(truncatedEmptySummary.skippedEmpty).toBe(0);
  });
});
