import { describe, expect, it } from "vitest";
import {
  GithubUnavailableError,
  TrackerNotConnectedError,
  TrackerRateLimitedError,
} from "../../../src/domain/errors";
import type { RepoFullName } from "../../../src/domain/github";
import { asMemberId, asMembershipId, asTeamId } from "../../../src/domain/ids";
import type { GithubPendingSource } from "../../../src/domain/ports";
import {
  hasPendingItems,
  listMyPending,
  type ListMyPendingDeps,
} from "../../../src/domain/usecases/list-my-pending";
import {
  fakeGithubOrgClaimRepo,
  fakeLogger,
  fakeMemberRepo,
  fakeMembershipRepo,
  fakeProfileRepo,
  fakeRepoTopicLinkRepo,
} from "../../fakes";
import { fakeTaskTracker, fakeTrackerSettingsRepo } from "../../support/clickup-bot";

const TEAM = asTeamId("team-pending");
const USER_ID = 42;

async function setupDeps(options: {
  githubUsername?: string;
  linkedRepos?: RepoFullName[];
  claimedOrgs?: string[];
  githubSource?: GithubPendingSource;
  tracker?: ReturnType<typeof fakeTaskTracker> | null;
} = {}) {
  const memberRepo = fakeMemberRepo();
  const membershipRepo = fakeMembershipRepo(memberRepo);
  const profileRepo = fakeProfileRepo();
  const repoTopicLinkRepo = fakeRepoTopicLinkRepo();
  const claimedOrgs =
    options.claimedOrgs ??
    [...new Set((options.linkedRepos ?? []).map((r) => r.split("/")[0]!))];
  const githubOrgClaimRepo = fakeGithubOrgClaimRepo();
  for (const orgLogin of claimedOrgs) {
    githubOrgClaimRepo.rows.push({ teamId: TEAM, orgLogin });
  }
  const logger = fakeLogger();

  await memberRepo.upsert({ id: asMemberId("m-1"), telegramUserId: USER_ID, createdAt: 0 });
  await membershipRepo.create(
    {
      id: asMembershipId("ms-1"),
      teamId: TEAM,
      memberId: asMemberId("m-1"),
      role: "member",
      joinedAt: 0,
    },
    {} as never,
  );

  if (options.githubUsername !== undefined) {
    await profileRepo.upsertField(
      TEAM,
      {
        teamId: TEAM,
        membershipId: asMembershipId("ms-1"),
        field: "github_username",
        value: options.githubUsername,
        keyVersion: null,
        updatedAt: 0,
      },
      asMembershipId("ms-1"),
      {} as never,
    );
  }

  for (const repo of options.linkedRepos ?? []) {
    await repoTopicLinkRepo.upsert(TEAM, {
      teamId: TEAM,
      repoFullName: repo,
      orgLogin: repo.split("/")[0]!,
      threadId: 10,
      createdAt: 0,
      updatedAt: 0,
    });
  }

  const deps: ListMyPendingDeps = {
    memberRepo,
    membershipRepo,
    profileRepo,
    repoTopicLinkRepo,
    githubOrgClaimRepo,
    taskTracker: options.tracker === null ? undefined : (options.tracker ?? fakeTaskTracker()),
    trackerSettingsRepo: options.tracker === null ? undefined : fakeTrackerSettingsRepo(),
    githubPendingSource: options.githubSource,
    logger,
  };
  return { deps, logger };
}

describe("listMyPending", () => {
  it("merges ClickUp open tasks with GitHub assigned issues and PR review requests", async () => {
    const tracker = fakeTaskTracker({
      listOpenTasks: async () => ({
        tasks: [
          {
            name: "Ship Phase 1",
            status: "in progress",
            dueDate: null,
            url: "https://app.clickup.com/t/1",
          },
        ],
        hasMore: false,
      }),
    });
    const githubCalls: Array<{ login: string; repos: readonly RepoFullName[] }> = [];
    const githubSource: GithubPendingSource = {
      async listPendingForUser(login, repos) {
        githubCalls.push({ login, repos });
        return {
          assignedIssues: [
            {
              repo: "org/web" as RepoFullName,
              number: 7,
              title: "Fix login",
              url: "https://github.com/org/web/issues/7",
              updatedAt: "2026-05-01T00:00:00Z",
            },
          ],
          reviewRequests: [
            {
              repo: "org/api" as RepoFullName,
              number: 19,
              title: "Add endpoint",
              url: "https://github.com/org/api/pull/19",
              updatedAt: "2026-05-01T00:00:00Z",
            },
          ],
        };
      },
    };

    const { deps } = await setupDeps({
      githubUsername: "@octocat",
      linkedRepos: ["org/web" as RepoFullName, "org/api" as RepoFullName],
      githubSource,
      tracker,
    });

    const result = await listMyPending({ teamId: TEAM, telegramUserId: USER_ID }, deps);

    expect(githubCalls).toEqual([
      { login: "octocat", repos: ["org/web", "org/api"] },
    ]);
    expect(result.clickUp).toMatchObject({
      kind: "ok",
      result: { kind: "tasks", tasks: [{ name: "Ship Phase 1" }] },
    });
    expect(result.github).toMatchObject({
      kind: "ok",
      assignedIssues: [{ number: 7 }],
      reviewRequests: [{ number: 19 }],
    });
    expect(hasPendingItems(result)).toBe(true);
  });

  it("degrades gracefully when GitHub App is not configured", async () => {
    const { deps } = await setupDeps({ githubSource: undefined });
    const result = await listMyPending({ teamId: TEAM, telegramUserId: USER_ID }, deps);
    expect(result.github).toEqual({ kind: "not-configured" });
    expect(result.clickUp.kind).toBe("ok");
  });

  it("reports missing github_username or no linked repos without calling GitHub API", async () => {
    let called = false;
    const githubSource: GithubPendingSource = {
      async listPendingForUser() {
        called = true;
        return { assignedIssues: [], reviewRequests: [] };
      },
    };

    const noUser = await setupDeps({ githubSource, linkedRepos: ["org/a" as RepoFullName] });
    const r1 = await listMyPending({ teamId: TEAM, telegramUserId: USER_ID }, noUser.deps);
    expect(r1.github).toEqual({ kind: "no-github-username" });

    const noRepos = await setupDeps({ githubSource, githubUsername: "alice", linkedRepos: [] });
    const r2 = await listMyPending({ teamId: TEAM, telegramUserId: USER_ID }, noRepos.deps);
    expect(r2.github).toEqual({ kind: "no-linked-repos" });

    // Invalid GitHub usernames (qualifiers, double hyphens, trailing hyphen) are rejected safely
    for (const invalid of ["alice is:private", "a--b", "abc-", "-abc"]) {
      const badLogin = await setupDeps({
        githubSource,
        githubUsername: invalid,
        linkedRepos: ["org/a" as RepoFullName],
      });
      const r3 = await listMyPending({ teamId: TEAM, telegramUserId: USER_ID }, badLogin.deps);
      expect(r3.github).toEqual({ kind: "no-github-username" });
    }
    expect(called).toBe(false);
  });

  it("excludes linked repos whose org claim was removed", async () => {
    const seenRepos: RepoFullName[][] = [];
    const githubSource: GithubPendingSource = {
      async listPendingForUser(_login, repos) {
        seenRepos.push([...repos]);
        return { assignedIssues: [], reviewRequests: [], hasMore: true };
      },
    };

    const { deps } = await setupDeps({
      githubUsername: "alice",
      linkedRepos: ["claimed-org/a" as RepoFullName, "unclaimed-org/b" as RepoFullName],
      claimedOrgs: ["claimed-org"],
      githubSource,
    });

    const result = await listMyPending({ teamId: TEAM, telegramUserId: USER_ID }, deps);
    expect(seenRepos).toEqual([["claimed-org/a"]]);
    expect(result.github).toMatchObject({ kind: "ok", hasMore: true });
  });

  it("isolates ClickUp and GitHub failures so the healthy source still succeeds", async () => {
    const failingTracker = fakeTaskTracker({
      listWorkspaces: async () => {
        throw new TrackerNotConnectedError();
      },
    });
    const githubSource: GithubPendingSource = {
      async listPendingForUser() {
        return {
          assignedIssues: [
            {
              repo: "org/a" as RepoFullName,
              number: 1,
              title: "Issue 1",
              url: "https://github.com/org/a/issues/1",
              updatedAt: "",
            },
          ],
          reviewRequests: [],
        };
      },
    };

    const s1 = await setupDeps({
      tracker: failingTracker,
      githubSource,
      githubUsername: "alice",
      linkedRepos: ["org/a" as RepoFullName],
    });
    const r1 = await listMyPending({ teamId: TEAM, telegramUserId: USER_ID }, s1.deps);
    expect(r1.clickUp).toEqual({ kind: "not-connected" });
    expect(r1.github.kind).toBe("ok");
    expect(hasPendingItems(r1)).toBe(true);

    const rateLimitedTracker = fakeTaskTracker({
      listWorkspaces: async () => {
        throw new TrackerRateLimitedError("limit");
      },
    });
    const failingGithub: GithubPendingSource = {
      async listPendingForUser() {
        throw new GithubUnavailableError("down", "network");
      },
    };
    const s2 = await setupDeps({
      tracker: rateLimitedTracker,
      githubSource: failingGithub,
      githubUsername: "alice",
      linkedRepos: ["org/a" as RepoFullName],
    });
    const r2 = await listMyPending({ teamId: TEAM, telegramUserId: USER_ID }, s2.deps);
    expect(r2.clickUp).toEqual({ kind: "rate-limited" });
    expect(r2.github).toEqual({ kind: "unavailable" });
    expect(hasPendingItems(r2)).toBe(false);
  });
});
