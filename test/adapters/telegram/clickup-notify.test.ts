import { describe, expect, it, vi } from "vitest";
import { clickupCopy } from "../../../src/adapters/telegram/copy";
import { TrackerUnavailableError, TrackerWebhookRefusedError } from "../../../src/domain/errors";
import { fakeTaskTracker, makeClickUpBot, TEAM } from "../../support/clickup-bot";

const ENDPOINT = "https://bot.example/clickup/webhook";

async function withList(role: "admin" | "member" = "admin", tracker = fakeTaskTracker()) {
  const bot = await makeClickUpBot({ role, tracker });
  await bot.trackerSettingsRepo.setDefaultList(TEAM, "9", { id: "5", name: "Backlog" }, 0);
  return { ...bot, tracker };
}

const called = (tracker: ReturnType<typeof fakeTaskTracker>) => tracker.seen.map(([name]) => name);

describe("/clickup_notify", () => {
  it("creates a webhook for the default list and remembers the topic and the admin", async () => {
    const bot = await withList();
    await bot.send("/clickup_notify", "topic");
    expect(bot.tracker.seen).toEqual([
      ["createWebhook", 42, { workspaceId: "9", listId: "5", endpoint: ENDPOINT }],
    ]);
    expect(await bot.trackerWebhookRepo.findByTeam(TEAM)).toEqual({
      teamId: TEAM,
      webhookId: "wh-1",
      workspaceId: "9",
      listId: "5",
      threadId: 7,
      adminTelegramUserId: 42,
    });
    // The group is warned that it will see task names.
    expect(bot.replies[0]?.text).toBe(clickupCopy.notifyOn("Backlog"));
    expect(bot.replies[0]?.text).toContain("no incluyen el texto de los comentarios");
  });

  it("replaces the previous webhook when run again", async () => {
    const bot = await withList();
    await bot.send("/clickup_notify", "topic");
    await bot.send("/clickup_notify", "topic");
    expect(called(bot.tracker)).toEqual(["createWebhook", "deleteWebhook", "createWebhook"]);
  });

  it("is for admins, inside a topic, with a default list", async () => {
    const member = await withList("member");
    await member.send("/clickup_notify", "topic");
    await member.send("/clickup_notify_off", "topic");
    expect(member.replies.map((r) => r.text)).toEqual([clickupCopy.adminOnly, clickupCopy.adminOnly]);

    const general = await withList();
    await general.send("/clickup_notify", "group");
    await general.send("/clickup_notify");
    expect(general.replies.map((r) => r.text)).toEqual([clickupCopy.notifyTopic, clickupCopy.notifyTopic]);

    const noList = await makeClickUpBot({ role: "admin" });
    await noList.send("/clickup_notify", "topic");
    expect(noList.replies[0]?.text).toBe(clickupCopy.noDefaultList);

    for (const bot of [member, general]) expect(bot.tracker.seen).toEqual([]);
  });

  it("blames the ClickUp role or the server setting only when that is the cause", async () => {
    for (const [reason, reply] of [
      ["role", clickupCopy.notifyRoleRequired],
      ["endpoint", clickupCopy.notifyEndpointRefused],
    ] as const) {
      const tracker = fakeTaskTracker({
        createWebhook: async () => {
          throw new TrackerWebhookRefusedError(reason);
        },
      });
      const bot = await withList("admin", tracker);
      await bot.send("/clickup_notify", "topic");
      expect(bot.replies.map((r) => r.text)).toEqual([reply]);
      expect(await bot.trackerWebhookRepo.findByTeam(TEAM)).toBeNull();
    }
    expect(clickupCopy.notifyFailed).not.toMatch(/propietario|administrador/);
  });

  it("explains a refused webhook and stays off", async () => {
    const tracker = fakeTaskTracker({
      createWebhook: async () => {
        throw new TrackerUnavailableError("nope");
      },
    });
    const bot = await withList("admin", tracker);
    await bot.send("/clickup_notify", "topic");
    expect(bot.replies[0]?.text).toBe(clickupCopy.notifyFailed);
    expect(await bot.trackerWebhookRepo.findByTeam(TEAM)).toBeNull();
  });
});

describe("webhook failure logs", () => {
  it("say why ClickUp refused to create or delete the webhook", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const tracker = fakeTaskTracker({
      createWebhook: async () => {
        throw new TrackerUnavailableError("nope", "clickup-400");
      },
      deleteWebhook: async () => {
        throw new TrackerUnavailableError("nope", "webhook-not-found");
      },
    });
    const bot = await withList("admin", tracker);
    await bot.trackerWebhookRepo.save(
      { teamId: TEAM, webhookId: "wh-0", workspaceId: "9", listId: "5", threadId: 7, adminTelegramUserId: 1 },
      "s",
      0,
    );
    await bot.send("/clickup_notify", "topic");
    const logs = spy.mock.calls.map(([line]) => JSON.parse(line as string) as Record<string, unknown>);
    spy.mockRestore();

    expect(logs).toContainEqual(
      expect.objectContaining({ event: "clickup-delete-webhook", outcome: "error", reason: "webhook-not-found" }),
    );
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "clickup-create-webhook", outcome: "error", reason: "clickup-400" }),
    );
  });
});

describe("/clickup_notify_off", () => {
  it("deletes the webhook and forgets it", async () => {
    const bot = await withList();
    await bot.send("/clickup_notify", "topic");
    await bot.send("/clickup_notify_off", "topic");
    expect(bot.tracker.seen.at(-1)).toEqual(["deleteWebhook", 42, { workspaceId: "9", webhookId: "wh-1" }]);
    expect(await bot.trackerWebhookRepo.findByTeam(TEAM)).toBeNull();
    expect(bot.replies.at(-1)?.text).toBe(clickupCopy.notifyOff);

    await bot.send("/clickup_notify_off", "topic");
    expect(bot.replies.at(-1)?.text).toBe(clickupCopy.notifyAlreadyOff);
  });

  it("turns off even when ClickUp does not delete the webhook, and says so", async () => {
    const tracker = fakeTaskTracker({
      deleteWebhook: async () => {
        throw new TrackerUnavailableError("not yours");
      },
    });
    const bot = await withList("admin", tracker);
    await bot.send("/clickup_notify", "topic");
    await bot.send("/clickup_notify_off", "topic");
    expect(await bot.trackerWebhookRepo.findByTeam(TEAM)).toBeNull();
    expect(bot.replies.at(-1)?.text).toBe(clickupCopy.notifyOffKept);
  });
});
