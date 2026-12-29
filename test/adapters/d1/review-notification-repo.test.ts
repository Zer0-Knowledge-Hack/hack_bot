import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createD1GithubReviewerResolver,
  createD1ReviewNotificationRepo,
} from "../../../src/adapters/d1/review-notification-repo";
import { parseRepoFullName } from "../../../src/domain/github";
import { asTeamId } from "../../../src/domain/ids";
import { toBlob } from "../../../src/adapters/d1/blob";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

async function seedTeamAndRepo(teamId: string, chatId: number, org: string, repo: string) {
  await env.DB.prepare(
    "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
  )
    .bind(teamId, chatId, 0)
    .run();
  await env.DB.prepare(
    "INSERT INTO github_org_claims (org_login, team_id, created_at) VALUES (?, ?, ?)",
  )
    .bind(org, teamId, 0)
    .run();
  await env.DB.prepare(
    `INSERT INTO repo_topic_links
      (team_id, repo_full_name, org_login, thread_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(teamId, repo, org, 100, 0, 0)
    .run();
}

async function seedMemberWithGithub(
  teamId: string,
  memberId: string,
  membershipId: string,
  telegramUserId: number,
  githubUsername: string,
) {
  await env.DB.prepare(
    "INSERT INTO members (id, telegram_user_id, created_at) VALUES (?, ?, ?)",
  )
    .bind(memberId, telegramUserId, 0)
    .run();
  await env.DB.prepare(
    "INSERT INTO memberships (id, team_id, member_id, role, joined_at) VALUES (?, ?, ?, 'member', 0)",
  )
    .bind(membershipId, teamId, memberId)
    .run();
  await env.DB.prepare(
    `INSERT INTO profile_fields (team_id, membership_id, field, value, key_version, updated_at)
     VALUES (?, ?, 'github_username', ?, NULL, 0)`,
  )
    .bind(teamId, membershipId, toBlob(new TextEncoder().encode(githubUsername)))
    .run();
}

describe("createD1ReviewNotificationRepo", () => {
  it("persists, updates headSha/draft, resolves/closes, and queries stale linked rows", async () => {
    const teamId = asTeamId("rev-d1-team-1");
    const repo = parseRepoFullName("rev-org-1/app")!;
    await seedTeamAndRepo(teamId, 810_001, "rev-org-1", repo);

    const repoAdapter = createD1ReviewNotificationRepo(env.DB);
    const t0 = 1_700_000_000_000;

    await repoAdapter.upsertPending(teamId, {
      repo,
      prNumber: 10,
      headSha: "sha-1",
      reviewerLogin: "Alice",
      prTitle: "Initial PR",
      prUrl: "https://github.com/rev-org-1/app/pull/10",
      isDraft: true,
      requestedAt: t0,
      lastNotifiedAt: null,
      updatedAt: t0,
    });

    await repoAdapter.updateHeadSha(teamId, repo, 10, "sha-2", t0 + 1000);
    let pending = await repoAdapter.listPendingByPr(teamId, repo, 10);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      reviewerLogin: "alice",
      headSha: "sha-2",
      isDraft: true,
      state: "pending",
      lastNotifiedAt: null,
    });

    // Draft rows are excluded from stale scan even after 24h
    let stale = await repoAdapter.listStalePending(t0 + DAY_MS, DAY_MS, DAY_MS);
    expect(stale.filter((r) => r.teamId === teamId)).toHaveLength(0);

    // Ready for review resets requested_at to t0 + 2000 so draft time does not count
    await repoAdapter.updateDraftStatus(teamId, repo, 10, false, t0 + 2000);
    stale = await repoAdapter.listStalePending(t0 + DAY_MS, DAY_MS, DAY_MS);
    expect(stale.filter((r) => r.teamId === teamId)).toHaveLength(0);
    stale = await repoAdapter.listStalePending(t0 + 2000 + DAY_MS, DAY_MS, DAY_MS);
    expect(stale.filter((r) => r.teamId === teamId)).toHaveLength(1);

    // Marking notified activates 24h cooldown
    await repoAdapter.markNotified(teamId, repo, 10, "ALICE", t0 + 2000 + DAY_MS);
    stale = await repoAdapter.listStalePending(t0 + 2000 + DAY_MS + 12 * HOUR_MS, DAY_MS, DAY_MS);
    expect(stale.filter((r) => r.teamId === teamId)).toHaveLength(0);

    stale = await repoAdapter.listStalePending(t0 + 2000 + 2 * DAY_MS, DAY_MS, DAY_MS);
    expect(stale.filter((r) => r.teamId === teamId)).toHaveLength(1);

    // Closing then reopening restores closed rows to pending
    await repoAdapter.markPrClosed(teamId, repo, 10, t0 + 2000 + 2 * DAY_MS + 1);
    expect(await repoAdapter.listPendingByPr(teamId, repo, 10)).toHaveLength(0);
    await repoAdapter.reopenPr(
      teamId,
      repo,
      10,
      false,
      t0 + 2000 + 2 * DAY_MS + 2,
      t0 + 2000 + 2 * DAY_MS + 2,
      { headSha: "sha-reopened" },
    );
    pending = await repoAdapter.listPendingByPr(teamId, repo, 10);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ state: "pending", headSha: "sha-reopened" });

    // Resolving removes it from pending and stale scans
    await repoAdapter.markReviewerResolved(teamId, repo, 10, "alice", t0 + 2000 + 2 * DAY_MS + 3);
    pending = await repoAdapter.listPendingByPr(teamId, repo, 10);
    expect(pending).toHaveLength(0);
    stale = await repoAdapter.listStalePending(t0 + 2000 + 3 * DAY_MS, DAY_MS, DAY_MS);
    expect(stale.filter((r) => r.teamId === teamId)).toHaveLength(0);
  });

  it("closes all pending rows for a repo on markRepoClosed", async () => {
    const teamId = asTeamId("rev-d1-team-close-repo");
    const repo = parseRepoFullName("rev-org-close/app")!;
    await seedTeamAndRepo(teamId, 810_004, "rev-org-close", repo);

    const repoAdapter = createD1ReviewNotificationRepo(env.DB);
    await repoAdapter.upsertPending(teamId, {
      repo,
      prNumber: 1,
      headSha: "sha-1",
      reviewerLogin: "alice",
      prTitle: "PR 1",
      prUrl: "https://github.com/rev-org-close/app/pull/1",
      isDraft: false,
      requestedAt: 1000,
      lastNotifiedAt: null,
      updatedAt: 1000,
    });
    await repoAdapter.markRepoClosed(teamId, repo, 2000);
    expect(await repoAdapter.listPendingByPr(teamId, repo, 1)).toHaveLength(0);
  });

  it("resets both requested_at and last_notified_at on draft -> ready for previously notified rows", async () => {
    const teamId = asTeamId("rev-d1-team-draft-reset");
    const repo = parseRepoFullName("rev-org-draft/app")!;
    await seedTeamAndRepo(teamId, 810_005, "rev-org-draft", repo);

    const repoAdapter = createD1ReviewNotificationRepo(env.DB);
    const t0 = 1_700_000_000_000;
    const draftAt = t0 + HOUR_MS;
    const readyAt = t0 + 48 * HOUR_MS;

    await repoAdapter.upsertPending(teamId, {
      repo,
      prNumber: 20,
      headSha: "sha-20",
      reviewerLogin: "alice",
      prTitle: "PR 20",
      prUrl: "https://github.com/rev-org-draft/app/pull/20",
      isDraft: false,
      requestedAt: t0,
      lastNotifiedAt: null,
      updatedAt: t0,
    });
    await repoAdapter.markNotified(teamId, repo, 20, "alice", t0);
    await repoAdapter.updateDraftStatus(teamId, repo, 20, true, draftAt);
    await repoAdapter.updateDraftStatus(teamId, repo, 20, false, readyAt);

    const pending = await repoAdapter.listPendingByPr(teamId, repo, 20);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      isDraft: false,
      requestedAt: readyAt,
      lastNotifiedAt: readyAt,
    });
  });

  it("scopes listStalePending to repos still present in repo_topic_links", async () => {
    const teamId = asTeamId("rev-d1-team-2");
    const repo = parseRepoFullName("rev-org-2/unlinked-later")!;
    await seedTeamAndRepo(teamId, 810_002, "rev-org-2", repo);

    const repoAdapter = createD1ReviewNotificationRepo(env.DB);
    const t0 = 1_700_000_000_000;
    await repoAdapter.upsertPending(teamId, {
      repo,
      prNumber: 7,
      headSha: "sha-7",
      reviewerLogin: "bob",
      prTitle: "PR 7",
      prUrl: "https://github.com/rev-org-2/unlinked-later/pull/7",
      isDraft: false,
      requestedAt: t0,
      lastNotifiedAt: null,
      updatedAt: t0,
    });

    // Remove repo link
    await env.DB.prepare(
      "DELETE FROM repo_topic_links WHERE team_id = ? AND repo_full_name = ?",
    )
      .bind(teamId, repo)
      .run();

    const stale = await repoAdapter.listStalePending(t0 + DAY_MS, DAY_MS, DAY_MS);
    expect(stale.filter((r) => r.teamId === teamId)).toHaveLength(0);
  });
});

describe("createD1GithubReviewerResolver", () => {
  it("resolves github_username case-insensitively and strips leading @ without touching PII_KEYRING", async () => {
    const teamId = asTeamId("rev-d1-team-3");
    const repo = parseRepoFullName("rev-org-3/app")!;
    await seedTeamAndRepo(teamId, 810_003, "rev-org-3", repo);
    await seedMemberWithGithub(teamId, "rev-mem-1", "rev-ms-1", 900_001, "@OctoCat");

    const resolver = createD1GithubReviewerResolver(env.DB);

    expect(await resolver.findTelegramUserIdByGithubLogin(teamId, "octocat")).toBe(900_001);
    expect(await resolver.findTelegramUserIdByGithubLogin(teamId, "OCTOCAT")).toBe(900_001);
    expect(await resolver.findTelegramUserIdByGithubLogin(teamId, "unknown")).toBeNull();
  });
});
