import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createD1TrackerSettingsRepo } from "../../../src/adapters/d1/clickup-settings-repo";
import { clickupCopy } from "../../../src/adapters/telegram/copy";
import { formatMyTasks } from "../../../src/adapters/telegram/clickup-format";
import { TrackerNotConnectedError } from "../../../src/domain/errors";
import { asTeamId } from "../../../src/domain/ids";
import { fakeTaskTracker, GROUP_ID, makeClickUpBot, TEAM } from "../../support/clickup-bot";

const task = { name: "Ship", status: "to do", dueDate: Date.UTC(2026, 11, 24), url: "https://app.clickup.com/t/a" };
const two = async () => [
  { id: "9", name: "Team" },
  { id: "10", name: "Other" },
];

describe("/mytasks", () => {
  it("lists the caller's open tasks with status, due date and link", async () => {
    const tracker = fakeTaskTracker({ listOpenTasks: async () => ({ tasks: [task], hasMore: false }) });
    const bot = await makeClickUpBot({ tracker });
    await bot.send("/mytasks");
    expect(tracker.seen).toContainEqual(["listOpenTasks", 42, { workspaceId: "9", assigneeId: 7 }]);
    for (const part of ["Ship", "to do", "24/12", task.url]) expect(bot.replies[0]?.text).toContain(part);
  });

  it("answers in private when asked in a group", async () => {
    const tracker = fakeTaskTracker({ listOpenTasks: async () => ({ tasks: [task], hasMore: false }) });
    const bot = await makeClickUpBot({ tracker });
    await bot.send("/mytasks", "group");
    expect(bot.chatPublisher.posted).toEqual([
      { chatId: 42, threadId: null, text: expect.stringContaining("Ship") },
    ]);
    expect(bot.replies).toEqual([{ chatId: GROUP_ID, text: clickupCopy.sentPrivately }]);
  });

  it("tells a person who is not connected how to connect", async () => {
    const tracker = fakeTaskTracker({
      listWorkspaces: async () => {
        throw new TrackerNotConnectedError();
      },
    });
    const bot = await makeClickUpBot({ tracker });
    await bot.send("/mytasks", "group");
    expect(bot.replies).toEqual([{ chatId: GROUP_ID, text: clickupCopy.connectFirst }]);
  });

  it("asks an admin to choose between several workspaces, then uses the stored one", async () => {
    const tracker = fakeTaskTracker({ listWorkspaces: two });
    const bot = await makeClickUpBot({ tracker, role: "admin" });
    await bot.send("/mytasks");
    expect(bot.replies[0]?.text).toBe(clickupCopy.chooseWorkspace(["Team (9)", "Other (10)"]));

    await bot.send("/clickup_workspace other");
    expect(await bot.trackerSettingsRepo.get(TEAM)).toMatchObject({ workspaceId: "10" });
    await bot.send("/mytasks");
    expect(tracker.seen).toContainEqual(["listOpenTasks", 42, { workspaceId: "10", assigneeId: 7 }]);
  });

  it("lets only an admin choose the workspace", async () => {
    const bot = await makeClickUpBot({ tracker: fakeTaskTracker({ listWorkspaces: two }) });
    await bot.send("/clickup_workspace 10");
    expect(bot.replies[0]?.text).toBe(clickupCopy.adminOnly);
    expect(await bot.trackerSettingsRepo.get(TEAM)).toBeNull();
  });

  it("cuts a long list within the Telegram limit and says there are more", () => {
    const text = formatMyTasks({ kind: "tasks", tasks: Array(200).fill(task), hasMore: true });
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toContain("más");
    expect(text.endsWith(clickupCopy.moreInClickUp)).toBe(true);
  });
});

describe("D1 tracker settings", () => {
  it("keeps the list within its workspace", async () => {
    await env.DB.prepare("INSERT INTO teams (id, telegram_chat_id, created_at) VALUES ('t-cu', -555, 0)").run();
    const repo = createD1TrackerSettingsRepo(env.DB);
    const team = asTeamId("t-cu");
    await expect(repo.get(team)).resolves.toBeNull();
    await repo.setDefaultList(team, "9", { id: "5", name: "Backlog" }, 1);
    await repo.setWorkspace(team, "9", 2);
    await expect(repo.get(team)).resolves.toEqual({ workspaceId: "9", listId: "5", listName: "Backlog" });
    await repo.setWorkspace(team, "10", 3);
    await expect(repo.get(team)).resolves.toEqual({ workspaceId: "10", listId: null, listName: null });
  });
});
