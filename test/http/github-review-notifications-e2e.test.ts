import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { app } from "../../src/index";
import type { Env } from "../../src/index";
import { toBlob } from "../../src/adapters/d1/blob";
import { signHex } from "../support/github-hmac";
import { stubTelegramApi } from "../support/telegram-stub";

const GITHUB_WEBHOOK_SECRET = (env as unknown as { GITHUB_WEBHOOK_SECRET: string })
  .GITHUB_WEBHOOK_SECRET;

afterEach(() => {
  vi.unstubAllGlobals();
});

async function seedFixture(opts: {
  teamId: string;
  chatId: number;
  org: string;
  repo: string;
  threadId: number;
  memberId: string;
  membershipId: string;
  telegramUserId: number;
  githubUsername: string;
}) {
  await env.DB.prepare(
    "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
  )
    .bind(opts.teamId, opts.chatId, 0)
    .run();
  await env.DB.prepare(
    "INSERT INTO github_org_claims (org_login, team_id, created_at) VALUES (?, ?, ?)",
  )
    .bind(opts.org, opts.teamId, 0)
    .run();
  await env.DB.prepare(
    `INSERT INTO repo_topic_links
      (team_id, repo_full_name, org_login, thread_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(opts.teamId, opts.repo, opts.org, opts.threadId, 0, 0)
    .run();
  await env.DB.prepare(
    "INSERT INTO members (id, telegram_user_id, created_at) VALUES (?, ?, ?)",
  )
    .bind(opts.memberId, opts.telegramUserId, 0)
    .run();
  await env.DB.prepare(
    "INSERT INTO memberships (id, team_id, member_id, role, joined_at) VALUES (?, ?, ?, 'member', 0)",
  )
    .bind(opts.membershipId, opts.teamId, opts.memberId)
    .run();
  await env.DB.prepare(
    `INSERT INTO profile_fields (team_id, membership_id, field, value, key_version, updated_at)
     VALUES (?, ?, 'github_username', ?, NULL, 0)`,
  )
    .bind(
      opts.teamId,
      opts.membershipId,
      toBlob(new TextEncoder().encode(opts.githubUsername)),
    )
    .run();
}

async function postGithub(body: unknown, githubEvent = "pull_request") {
  const raw = JSON.stringify(body);
  const signature = `sha256=${await signHex(raw, GITHUB_WEBHOOK_SECRET)}`;
  return app.request(
    "/github/webhook",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Hub-Signature-256": signature,
        "X-GitHub-Event": githubEvent,
      },
      body: raw,
    },
    env as unknown as Env,
  );
}

describe("GitHub PR review notifications — webhook + scheduled E2E", () => {
  it("sends topic alert + immediate reviewer DM on review_requested, stays silent in topic on synchronize/draft, and cleans up on close", async () => {
    const calls = stubTelegramApi();
    const repo = "p2-e2e-org-1/service";
    await seedFixture({
      teamId: "p2-e2e-team-1",
      chatId: 750_001,
      org: "p2-e2e-org-1",
      repo,
      threadId: 333,
      memberId: "p2-mem-1",
      membershipId: "p2-ms-1",
      telegramUserId: 950_001,
      githubUsername: "reviewer-alice",
    });

    // 1. review_requested on non-draft PR -> topic alert + reviewer DM
    const res1 = await postGithub({
      action: "review_requested",
      number: 12,
      sender: { login: "author-bob" },
      repository: { full_name: repo },
      requested_reviewer: { login: "reviewer-alice" },
      pull_request: {
        title: "Ship Phase 2",
        html_url: `https://github.com/${repo}/pull/12`,
        merged: false,
        draft: false,
        head: { sha: "sha-initial" },
      },
    });
    expect(res1.status).toBe(200);
    const sends1 = calls.filter((c) => c.method === "sendMessage");
    expect(sends1).toHaveLength(2);
    // The topic alert goes out before the DM, so a slow DM cannot hold it back.
    expect(sends1.map((c) => (c.body as { chat_id: number }).chat_id)).toEqual([750_001, 950_001]);
    const topicMsg = sends1.find(
      (c) => (c.body as { chat_id: number }).chat_id === 750_001,
    );
    const dmMsg = sends1.find(
      (c) => (c.body as { chat_id: number }).chat_id === 950_001,
    );
    expect(topicMsg?.body).toMatchObject({ chat_id: 750_001, message_thread_id: 333 });
    expect(dmMsg?.body).toMatchObject({ chat_id: 950_001 });
    expect((dmMsg?.body as { message_thread_id?: number }).message_thread_id).toBeUndefined();
    expect((dmMsg?.body as { text: string }).text).toContain("Ship Phase 2");

    // 2. synchronize -> updates head_sha in D1, sends NO topic alert and NO DM
    const res2 = await postGithub({
      action: "synchronize",
      number: 12,
      sender: { login: "author-bob" },
      repository: { full_name: repo },
      pull_request: {
        title: "Ship Phase 2",
        html_url: `https://github.com/${repo}/pull/12`,
        merged: false,
        draft: false,
        head: { sha: "sha-updated" },
      },
    });
    expect(res2.status).toBe(200);
    expect(calls.filter((c) => c.method === "sendMessage")).toHaveLength(2);

    const rowAfterSync = await env.DB.prepare(
      "SELECT head_sha, state FROM github_review_notifications WHERE team_id = ? AND repo = ? AND pr_number = ?",
    )
      .bind("p2-e2e-team-1", repo, 12)
      .first<{ head_sha: string; state: string }>();
    expect(rowAfterSync).toEqual({ head_sha: "sha-updated", state: "pending" });

    // 3. closed -> marks tracking row closed
    const res3 = await postGithub({
      action: "closed",
      number: 12,
      sender: { login: "author-bob" },
      repository: { full_name: repo },
      pull_request: {
        title: "Ship Phase 2",
        html_url: `https://github.com/${repo}/pull/12`,
        merged: true,
        draft: false,
        head: { sha: "sha-updated" },
      },
    });
    expect(res3.status).toBe(200);
    const rowAfterClose = await env.DB.prepare(
      "SELECT state FROM github_review_notifications WHERE team_id = ? AND repo = ? AND pr_number = ?",
    )
      .bind("p2-e2e-team-1", repo, 12)
      .first<{ state: string }>();
    expect(rowAfterClose?.state).toBe("closed");
  });

  it("scheduled() sends stale reminder DMs for 24h+ pending reviews and deduplicates on immediate re-run", async () => {
    const calls = stubTelegramApi();
    const repo = "p2-e2e-org-2/api";
    await seedFixture({
      teamId: "p2-e2e-team-2",
      chatId: 750_002,
      org: "p2-e2e-org-2",
      repo,
      threadId: 444,
      memberId: "p2-mem-2",
      membershipId: "p2-ms-2",
      telegramUserId: 950_002,
      githubUsername: "reviewer-carol",
    });

    const staleTime = Date.now() - 25 * 60 * 60 * 1000;
    await env.DB.prepare(
      `INSERT INTO github_review_notifications
        (team_id, repo, pr_number, head_sha, reviewer_login, pr_title, pr_url, is_draft, state, requested_at, last_notified_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?, ?)`,
    )
      .bind(
        "p2-e2e-team-2",
        repo,
        99,
        "sha-99",
        "reviewer-carol",
        "Stale PR",
        `https://github.com/${repo}/pull/99`,
        staleTime,
        staleTime,
        staleTime,
      )
      .run();

    await worker.scheduled(
      { cron: "0 * * * *", scheduledTime: Date.now() },
      env as unknown as Env,
    );

    const sendsAfterFirst = calls.filter((c) => c.method === "sendMessage");
    expect(sendsAfterFirst).toHaveLength(1);
    expect(sendsAfterFirst[0]?.body).toMatchObject({ chat_id: 950_002 });
    expect((sendsAfterFirst[0]?.body as { text: string }).text).toContain("Recordatorio");
    expect((sendsAfterFirst[0]?.body as { text: string }).text).toContain("Stale PR");

    // Second immediate run is deduplicated by the 24h cooldown
    await worker.scheduled(
      { cron: "0 * * * *", scheduledTime: Date.now() },
      env as unknown as Env,
    );
    expect(calls.filter((c) => c.method === "sendMessage")).toHaveLength(1);
  });

  it("marks reviewer resolved on pull_request_review:submitted without posting to the forum topic", async () => {
    const calls = stubTelegramApi();
    const repo = "p2-e2e-org-3/web";
    await seedFixture({
      teamId: "p2-e2e-team-3",
      chatId: 750_003,
      org: "p2-e2e-org-3",
      repo,
      threadId: 555,
      memberId: "p2-mem-3",
      membershipId: "p2-ms-3",
      telegramUserId: 950_003,
      githubUsername: "reviewer-dave",
    });

    await postGithub({
      action: "review_requested",
      number: 5,
      sender: { login: "author-bob" },
      repository: { full_name: repo },
      requested_reviewer: { login: "reviewer-dave" },
      pull_request: {
        title: "Review me",
        html_url: `https://github.com/${repo}/pull/5`,
        merged: false,
        draft: false,
        head: { sha: "sha-5" },
      },
    });
    const sendCountAfterRequest = calls.filter((c) => c.method === "sendMessage").length;
    expect(sendCountAfterRequest).toBe(2);

    const reviewRes = await postGithub(
      {
        action: "submitted",
        sender: { login: "reviewer-dave" },
        repository: { full_name: repo },
        review: { user: { login: "reviewer-dave" } },
        pull_request: {
          number: 5,
          title: "Review me",
          html_url: `https://github.com/${repo}/pull/5`,
          draft: false,
          head: { sha: "sha-5" },
        },
      },
      "pull_request_review",
    );

    expect(reviewRes.status).toBe(200);
    // No topic alert or DM sent on review submission
    expect(calls.filter((c) => c.method === "sendMessage")).toHaveLength(sendCountAfterRequest);

    const row = await env.DB.prepare(
      "SELECT state FROM github_review_notifications WHERE team_id = ? AND repo = ? AND pr_number = ? AND reviewer_login = ?",
    )
      .bind("p2-e2e-team-3", repo, 5, "reviewer-dave")
      .first<{ state: string }>();
    expect(row?.state).toBe("resolved");
  });
});
