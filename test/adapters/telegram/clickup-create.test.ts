import { describe, expect, it } from "vitest";
import { clickupCopy } from "../../../src/adapters/telegram/copy";
import { asMembershipId } from "../../../src/domain/ids";
import { fakeTaskTracker, GROUP_ID, makeClickUpBot, TEAM } from "../../support/clickup-bot";

async function withList(role: "admin" | "member" = "member", tracker = fakeTaskTracker()) {
  const bot = await makeClickUpBot({ role, tracker });
  await bot.trackerSettingsRepo.setDefaultList(TEAM, "9", { id: "5", name: "Product / Backlog" }, 0);
  return bot;
}

const creations = (seen: unknown[][]) => seen.filter((call) => call[0] === "createTask");

describe("/task", () => {
  it("proposes the task and creates nothing before confirmation", async () => {
    const tracker = fakeTaskTracker();
    const bot = await withList("member", tracker);
    await bot.send("/task Fix the login", "group");

    expect(bot.chatPublisher.posted[0]?.chatId).toBe(GROUP_ID);
    expect(bot.chatPublisher.posted[0]?.text).toContain("Fix the login");
    expect(bot.chatPublisher.posted[0]?.text).toContain("Product / Backlog");
    expect(bot.chatPublisher.postOptions[0]?.nlConfirmId).toBeDefined();
    expect(creations(tracker.seen)).toEqual([]);
  });

  it("takes the title and description from a feedback note", async () => {
    const bot = await withList();
    await bot.feedbackRepo.save(TEAM, {
      id: "abc123de-0000",
      teamId: TEAM,
      authorMembershipId: asMembershipId("ms-1"),
      repoHint: null,
      rawText: "Login fails\nOn Android only",
      sourceType: "voice",
      status: "inbox",
      createdAt: 0,
      updatedAt: 0,
    });
    await bot.send("/task abc123", "group");

    const id = bot.chatPublisher.postOptions[0]!.nlConfirmId!;
    expect((await bot.nlConfirmationRepo.findById(id))?.slots).toEqual({
      taskTitle: "Login fails",
      taskDescription: "Login fails\nOn Android only",
      listId: "5",
      listName: "Product / Backlog",
    });
  });

  it("proposes nothing for a note reference that matches no note", async () => {
    const bot = await withList();
    await bot.send("/task abc999", "group");
    expect(bot.replies[0]?.text).toBe(clickupCopy.taskUsage);
    expect(bot.chatPublisher.posted).toEqual([]);
  });

  it("explains how to set a list when there is none", async () => {
    const bot = await makeClickUpBot();
    await bot.send("/task Fix", "group");
    expect(bot.replies[0]?.text).toBe(clickupCopy.noDefaultList);
    expect(bot.chatPublisher.posted).toEqual([]);
  });

  it("shows usage without a title", async () => {
    const bot = await withList();
    await bot.send("/task", "group");
    expect(bot.replies[0]?.text).toBe(clickupCopy.taskUsage);
  });
});

describe("/clickup_list", () => {
  it("lets an admin set the default list by name", async () => {
    const bot = await makeClickUpBot({ role: "admin" });
    await bot.send("/clickup_list");
    expect(bot.replies[0]?.text).toContain("Product / Backlog (5)");
    await bot.send("/clickup_list backlog");
    expect(await bot.trackerSettingsRepo.get(TEAM)).toEqual({
      workspaceId: "9",
      listId: "5",
      listName: "Product / Backlog",
    });
  });

  it("refuses a member and stays out of groups", async () => {
    const bot = await makeClickUpBot();
    await bot.send("/clickup_list backlog");
    await bot.send("/clickup_list backlog", "group");
    expect(bot.replies.map((r) => r.text)).toEqual([clickupCopy.adminOnly, clickupCopy.continuePrivate]);
    expect(await bot.trackerSettingsRepo.get(TEAM)).toBeNull();
  });
});
