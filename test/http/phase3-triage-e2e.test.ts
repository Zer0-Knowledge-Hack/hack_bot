import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { app, createQueueHandler, type Env } from "../../src/index";
import { createAesGcmCipher } from "../../src/adapters/crypto/aes-gcm-cipher";
import { parseKeyRing } from "../../src/adapters/crypto/key-ring";
import { createD1PrTriageVerdictRepo } from "../../src/adapters/d1/pr-triage-verdict-repo";
import { createD1TriageMemoryRepo } from "../../src/adapters/d1/triage-memory-repo";
import { createD1UserAiConnectionRepo } from "../../src/adapters/d1/user-ai-connection-repo";
import { buildPrTriageConsumer, buildUserAiOnboarding } from "../../src/composition";
import { createBot } from "../../src/adapters/telegram/bot";
import { registerTriageCommands } from "../../src/adapters/telegram/triage-commands";
import { createD1MemberRepo } from "../../src/adapters/d1/member-repo";
import { createD1MembershipRepo } from "../../src/adapters/d1/membership-repo";
import { createD1RepoTopicLinkRepo } from "../../src/adapters/d1/repo-topic-link-repo";
import { asTeamId } from "../../src/domain/ids";
import type { RepoFullName } from "../../src/domain/github";
import { signHex } from "../support/github-hmac";
import { stubTelegramApi } from "../support/telegram-stub";
import { fakeChatPublisher, fakeClock, fakeIdGen, fakeLogger } from "../fakes";
import type { Update } from "grammy/types";

const TEST_KEYRING = JSON.stringify({
  active: 1,
  keys: { "1": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
});

const BOT_INFO = JSON.stringify({
  id: 8808165755,
  is_bot: true,
  first_name: "Hack Bot",
  username: "hackZK_bot",
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
});

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...(env as unknown as Env),
    BOT_TOKEN: "123:test-token",
    WEBHOOK_SECRET: "wh-secret",
    GITHUB_WEBHOOK_SECRET: "gh-secret",
    PII_KEYRING: TEST_KEYRING,
    BOT_INFO,
    BOT_PUBLIC_URL: "https://bot.example.com",
    ...overrides,
  };
}

describe("Phase 3 HTTP /ai/connect onboarding (one-time token expiry & replay protection)", () => {
  it("renders form on valid GET, saves encrypted credentials on POST, and blocks replay", async () => {
    const testEnv = makeEnv();
    const onboarding = buildUserAiOnboarding(testEnv)!;
    const { url } = await onboarding.createConnectLink(81001);
    const token = new URL(url).searchParams.get("token")!;

    // GET validates token without consuming it
    const getRes = await app.fetch(new Request(`https://bot.example.com/ai/connect?token=${encodeURIComponent(token)}`), testEnv);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Cache-Control")).toBe("no-store");
    expect(await getRes.text()).toContain('name="account_id"');

    // POST consumes token and stores AES-GCM encrypted credentials
    const form = new URLSearchParams({
      token,
      account_id: "0123456789abcdef0123456789abcdef",
      api_token: "cf_valid_workers_ai_token_12345",
    });
    const postRes = await app.fetch(
      new Request("https://bot.example.com/ai/connect", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      }),
      testEnv,
    );
    expect(postRes.status).toBe(200);

    const cipher = createAesGcmCipher(parseKeyRing(TEST_KEYRING));
    const connRepo = createD1UserAiConnectionRepo(env.DB, cipher);
    expect(await connRepo.getCredentials(81001)).toEqual({
      accountId: "0123456789abcdef0123456789abcdef",
      apiToken: "cf_valid_workers_ai_token_12345",
    });

    // Replay POST must fail with 400
    const replayRes = await app.fetch(
      new Request("https://bot.example.com/ai/connect", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      }),
      testEnv,
    );
    expect(replayRes.status).toBe(400);

    // Subsequent GET with used token must fail with 400
    const replayGet = await app.fetch(
      new Request(`https://bot.example.com/ai/connect?token=${encodeURIComponent(token)}`),
      testEnv,
    );
    expect(replayGet.status).toBe(400);
  });
});

describe("Phase 3 GitHub webhook: Analizar PR button & synchronize verdict voiding", () => {
  it("attaches Analizar PR button to review_requested DM and voids active verdicts on synchronize", async () => {
    const testEnv = makeEnv();
    const teamId = "team-p3-sync";
    await env.DB.batch([
      env.DB.prepare("INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)").bind(teamId, -9301, 0),
      env.DB.prepare("INSERT INTO members (id, telegram_user_id, created_at) VALUES (?, ?, ?)").bind("m-p3-1", 82001, 0),
      env.DB.prepare("INSERT INTO memberships (id, team_id, member_id, role, joined_at) VALUES (?, ?, ?, 'member', ?)").bind("ms-p3-1", teamId, "m-p3-1", 0),
      env.DB.prepare("INSERT INTO profile_fields (team_id, membership_id, field, value, key_version, updated_at) VALUES (?, ?, 'github_username', ?, NULL, 0)").bind(teamId, "ms-p3-1", new TextEncoder().encode("octoreviewer").buffer),
      env.DB.prepare("INSERT INTO github_org_claims (org_login, team_id, created_at) VALUES (?, ?, 0)").bind("p3org", teamId),
      env.DB.prepare("INSERT INTO repo_topic_links (team_id, repo_full_name, org_login, thread_id, created_at, updated_at) VALUES (?, ?, ?, 55, 0, 0)").bind(teamId, "p3org/app", "p3org"),
    ]);

    const calls = stubTelegramApi();
    try {
      // 1. review_requested webhook -> DM must carry "🔍 Analizar PR" inline button
      const reqPayload = JSON.stringify({
        action: "review_requested",
        number: 7,
        sender: { login: "author1" },
        repository: { full_name: "p3org/app" },
        pull_request: {
          title: "Fix retry logic",
          html_url: "https://github.com/p3org/app/pull/7",
          draft: false,
          head: { sha: "sha-initial-7" },
        },
        requested_reviewer: { login: "octoreviewer" },
      });
      const reqSig = `sha256=${await signHex(reqPayload, testEnv.GITHUB_WEBHOOK_SECRET)}`;
      const reqRes = await app.fetch(
        new Request("https://bot.example.com/github/webhook", {
          method: "POST",
          headers: {
            "X-GitHub-Event": "pull_request",
            "X-Hub-Signature-256": reqSig,
          },
          body: reqPayload,
        }),
        testEnv,
      );
      expect(reqRes.status).toBe(200);

      const dmCall = calls.find(
        (c) => c.method === "sendMessage" && (c.body as { chat_id?: number }).chat_id === 82001,
      );
      expect(dmCall).toBeDefined();
      const markup = (dmCall!.body as { reply_markup?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } }).reply_markup;
      expect(markup?.inline_keyboard[0]?.[0]).toEqual({
        text: "🔍 Analizar PR",
        callback_data: "ta:p3org/app:7",
      });

      // 2. Seed an active triage verdict for p3org/app#7
      const verdictRepo = createD1PrTriageVerdictRepo(env.DB);
      await verdictRepo.create({
        id: "verdict-sync-7",
        teamId: asTeamId(teamId),
        repo: "p3org/app" as RepoFullName,
        prNumber: 7,
        headSha: "sha-initial-7",
        telegramUserId: 82001,
        status: "active",
        verdict: "approve",
        summary: "Good",
        draftedComment: "LGTM",
        pendingEdit: false,
        dmMessageId: 100,
        expiresAt: Date.now() + 60_000,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      // 3. synchronize webhook -> immediately voids the active verdict
      const syncPayload = JSON.stringify({
        action: "synchronize",
        number: 7,
        sender: { login: "author1" },
        repository: { full_name: "p3org/app" },
        pull_request: {
          title: "Fix retry logic",
          html_url: "https://github.com/p3org/app/pull/7",
          draft: false,
          head: { sha: "sha-new-commit-8" },
        },
      });
      const syncSig = `sha256=${await signHex(syncPayload, testEnv.GITHUB_WEBHOOK_SECRET)}`;
      const syncRes = await app.fetch(
        new Request("https://bot.example.com/github/webhook", {
          method: "POST",
          headers: {
            "X-GitHub-Event": "pull_request",
            "X-Hub-Signature-256": syncSig,
          },
          body: syncPayload,
        }),
        testEnv,
      );
      expect(syncRes.status).toBe(200);

      const after = await verdictRepo.findById("verdict-sync-7");
      expect(after?.status).toBe("voided");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Phase 3 Telegram DM draft editing & pr-triage queue dispatch", () => {
  it("allows editing a request_changes draft in DM and sanitizes AI attribution", async () => {
    const teamId = "team-p3-edit";
    await env.DB.prepare("INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, 0)")
      .bind(teamId, -9302)
      .run();

    const verdictRepo = createD1PrTriageVerdictRepo(env.DB);
    const now = 50_000;
    await verdictRepo.create({
      id: "verdict-edit-1",
      teamId: asTeamId(teamId),
      repo: "p3org/app" as RepoFullName,
      prNumber: 9,
      headSha: "sha-edit-9",
      telegramUserId: 83001,
      status: "active",
      verdict: "request_changes",
      summary: "Needs tests",
      draftedComment: "Initial draft",
      pendingEdit: false,
      dmMessageId: 12,
      expiresAt: now + 60_000,
      createdAt: now,
      updatedAt: now,
    });

    stubTelegramApi();
    try {
      const bot = createBot("123:tok", JSON.parse(BOT_INFO));
      const publisher = fakeChatPublisher();
      registerTriageCommands(bot, {
        memberRepo: createD1MemberRepo(env.DB),
        membershipRepo: createD1MembershipRepo(env.DB, fakeIdGen(), fakeClock(now)),
        repoTopicLinkRepo: createD1RepoTopicLinkRepo(env.DB),
        triageMemoryRepo: createD1TriageMemoryRepo(env.DB),
        prTriageVerdictRepo: verdictRepo,
        chatPublisher: publisher,
        clock: fakeClock(now),
        logger: fakeLogger(),
        resolveTeam: async () => asTeamId(teamId),
      });

      // Step 1: Click "Editar comentario" button
      const cbUpdate: Update = {
        update_id: 1,
        callback_query: {
          id: "cb-1",
          from: { id: 83001, is_bot: false, first_name: "Ana" },
          chat_instance: "inst-1",
          data: "tv:ed:verdict-edit-1",
          message: {
            message_id: 12,
            date: 1000,
            chat: { id: 83001, type: "private", first_name: "Ana" },
            text: "Verdict",
          },
        },
      };
      await bot.handleUpdate(cbUpdate);

      // Step 2: Reply in DM with edited text containing AI attribution
      const textUpdate: Update = {
        update_id: 2,
        message: {
          message_id: 13,
          date: 1001,
          chat: { id: 83001, type: "private", first_name: "Ana" },
          from: { id: 83001, is_bot: false, first_name: "Ana" },
          text: "Please handle empty input arrays.\nCo-Authored-By: Claude <noreply@anthropic.com>",
        },
      };
      await bot.handleUpdate(textUpdate);

      const updated = await verdictRepo.findById("verdict-edit-1");
      expect(updated?.pendingEdit).toBe(false);
      expect(updated?.draftedComment).toBe("Please handle empty input arrays.");
      expect(publisher.posted.at(-1)?.text).toContain("Please handle empty input arrays.");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("dispatches pr-triage queue batch in createQueueHandler", async () => {
    const testEnv = makeEnv();
    const publisher = fakeChatPublisher();
    const workersAiClient = {
      runChat: vi.fn(async () =>
        JSON.stringify({
          verdict: "approve",
          summary: "Clean PR",
          draftedComment: "LGTM",
        }),
      ),
    };
    const githubPrReader = {
      getPullRequest: vi.fn(async () => ({
        repo: "p3org/app" as RepoFullName,
        prNumber: 15,
        title: "Small fix",
        body: "Fixes typo",
        url: "https://github.com/p3org/app/pull/15",
        headSha: "sha-queue-15",
        isDraft: false,
        state: "open" as const,
        ciState: "passing" as const,
        totalChangedLines: 4,
        files: [{ filename: "README.md", status: "modified", additions: 2, deletions: 2 }],
      })),
    };

    const handler = createQueueHandler(
      () => {
        throw new Error("hackathon consumer should not be called for pr-triage");
      },
      fakeLogger(),
      (e) =>
        buildPrTriageConsumer(e, {
          githubPrReader,
          workersAiClient,
          chatPublisher: publisher,
        }),
    );

    let acked = 0;
    await handler(
      {
        queue: "pr-triage",
        messages: [
          {
            body: {
              v: 1,
              kind: "pr-triage",
              teamId: "team-p3-edit",
              repo: "p3org/app",
              prNumber: 15,
              telegramUserId: 84001,
              chatId: 84001,
            },
            attempts: 1,
            ack: () => {
              acked += 1;
            },
            retry: () => {},
          },
        ],
      },
      testEnv,
    );

    expect(acked).toBe(1);
    // User 84001 has no connected CF credentials -> notice-only DM, zero LLM calls
    expect(workersAiClient.runChat).not.toHaveBeenCalled();
    expect(publisher.posted[0]?.text).toContain("/ai connect");
  });
});
