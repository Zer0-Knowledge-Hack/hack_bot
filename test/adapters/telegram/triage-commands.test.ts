import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { Update } from "grammy/types";
import { createD1MemberRepo } from "../../../src/adapters/d1/member-repo";
import { createD1MembershipRepo } from "../../../src/adapters/d1/membership-repo";
import { createD1PrTriageVerdictRepo } from "../../../src/adapters/d1/pr-triage-verdict-repo";
import { createD1RepoTopicLinkRepo } from "../../../src/adapters/d1/repo-topic-link-repo";
import { createD1TriageMemoryRepo } from "../../../src/adapters/d1/triage-memory-repo";
import { createBot } from "../../../src/adapters/telegram/bot";
import { registerTriageCommands } from "../../../src/adapters/telegram/triage-commands";
import type { RepoFullName } from "../../../src/domain/github";
import { asTeamId } from "../../../src/domain/ids";
import { fakeChatPublisher, fakeClock, fakeIdGen, fakeLogger } from "../../fakes";
import { stubTelegramApi } from "../../support/telegram-stub";

const BOT_INFO = {
  id: 8808165755,
  is_bot: true as const,
  first_name: "Hack Bot",
  username: "hackZK_bot",
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
};

function dmCommand(updateId: number, userId: number, text: string): Update {
  const cmdLen = text.indexOf(" ") === -1 ? text.length : text.indexOf(" ");
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1000,
      chat: { id: userId, type: "private", first_name: "User" },
      from: { id: userId, is_bot: false, first_name: "User" },
      text,
      entities: [{ type: "bot_command", offset: 0, length: cmdLen }],
    },
  };
}

describe("Telegram Phase 3 commands: memory cap, admin-only /triage, /cancel", () => {
  it("enforces 8 KB user memory cap, 4 KB baseline cap, admin-only /triage, and /memory show <= 4096 chars", async () => {
    const teamId = "team-tc-1";
    const adminUserId = 95001;
    const memberUserId = 95002;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, 0)").bind(teamId, -9501),
      env.DB.prepare("INSERT INTO members (id, telegram_user_id, created_at) VALUES (?, ?, 0)").bind("m-tc-admin", adminUserId),
      env.DB.prepare("INSERT INTO members (id, telegram_user_id, created_at) VALUES (?, ?, 0)").bind("m-tc-mem", memberUserId),
      env.DB.prepare("INSERT INTO memberships (id, team_id, member_id, role, joined_at) VALUES (?, ?, ?, 'admin', 0)").bind("ms-tc-admin", teamId, "m-tc-admin"),
      env.DB.prepare("INSERT INTO memberships (id, team_id, member_id, role, joined_at) VALUES (?, ?, ?, 'member', 0)").bind("ms-tc-mem", teamId, "m-tc-mem"),
    ]);

    const calls = stubTelegramApi();
    try {
      const bot = createBot("123:tok", JSON.parse(JSON.stringify(BOT_INFO)));
      const memoryRepo = createD1TriageMemoryRepo(env.DB);
      const verdictRepo = createD1PrTriageVerdictRepo(env.DB);
      const clock = fakeClock(50_000);

      registerTriageCommands(bot, {
        memberRepo: createD1MemberRepo(env.DB),
        membershipRepo: createD1MembershipRepo(env.DB, fakeIdGen(), clock),
        repoTopicLinkRepo: createD1RepoTopicLinkRepo(env.DB),
        triageMemoryRepo: memoryRepo,
        prTriageVerdictRepo: verdictRepo,
        chatPublisher: fakeChatPublisher(),
        clock,
        logger: fakeLogger(),
        resolveTeam: async () => asTeamId(teamId),
      });

      // 1. User memory > 8192 bytes is refused
      await bot.handleUpdate(dmCommand(1, adminUserId, `/memory set ${"a".repeat(8200)}`));
      expect((calls.at(-1)!.body as { text: string }).text).toContain("8192");

      // 2. Valid 6000-byte user memory succeeds and `/memory show` stays <= 4096 chars
      await bot.handleUpdate(dmCommand(2, adminUserId, `/memory set ${"b".repeat(6000)}`));
      await bot.handleUpdate(dmCommand(3, adminUserId, "/memory show"));
      const shownText = (calls.at(-1)!.body as { text: string }).text;
      expect(shownText.length).toBeLessThanOrEqual(4096);

      // 3. Non-admin `/triage baseline` is refused
      await bot.handleUpdate(dmCommand(4, memberUserId, "/triage baseline Be strict"));
      expect((calls.at(-1)!.body as { text: string }).text).toContain("Solo un administrador");

      // 4. Admin `/triage baseline` > 4096 bytes is refused; valid baseline succeeds
      await bot.handleUpdate(dmCommand(5, adminUserId, `/triage baseline ${"c".repeat(4200)}`));
      expect((calls.at(-1)!.body as { text: string }).text).toContain("4096");

      await bot.handleUpdate(dmCommand(6, adminUserId, "/triage baseline Require tests"));
      expect((await memoryRepo.getTeamBaseline(asTeamId(teamId)))?.criteria).toBe("Require tests");

      // 5. `/cancel` clears pending_edit without voiding the verdict
      await verdictRepo.create({
        id: "v-cancel-1",
        teamId: asTeamId(teamId),
        repo: "acme/app" as RepoFullName,
        prNumber: 3,
        headSha: "sha-3",
        telegramUserId: adminUserId,
        status: "active",
        verdict: "request_changes",
        summary: "s",
        draftedComment: "d",
        pendingEdit: true,
        dmMessageId: 1,
        expiresAt: 100_000,
        createdAt: 50_000,
        updatedAt: 50_000,
      });
      await bot.handleUpdate(dmCommand(7, adminUserId, "/cancel"));
      const afterCancel = await verdictRepo.findById("v-cancel-1");
      expect(afterCancel?.status).toBe("active");
      expect(afterCancel?.pendingEdit).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
