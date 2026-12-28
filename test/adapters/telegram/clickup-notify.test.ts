import { describe, expect, it, vi } from "vitest";
import { clickupCopy } from "../../../src/adapters/telegram/copy";
import { TrackerUnavailableError, TrackerWebhookRefusedError } from "../../../src/domain/errors";
import type { TrackerCache } from "../../../src/domain/ports";
import { createTtlCache } from "../../../src/domain/tracker-cache";
import { fakeClock } from "../../fakes";
import { fakeTaskTracker, GROUP_ID, makeClickUpBot, TEAM } from "../../support/clickup-bot";

const ENDPOINT = "https://bot.example/clickup/webhook";

const FOLDERS = [{ id: "30", name: "Web", lists: [{ id: "31", name: "Sprint" }, { id: "32", name: "Old" }] }];
const LISTS = [
  { id: "31", name: "Sprint", space: "Product", folder: "Web" },
  { id: "32", name: "Old", space: "Product", folder: "Web" },
  { id: "5", name: "Backlog", space: "Product", folder: null },
];

const trackerWith = (overrides: Parameters<typeof fakeTaskTracker>[0] = {}) =>
  fakeTaskTracker({ listFolders: async () => FOLDERS, listTaskLists: async () => LISTS, ...overrides });

async function setup(role: "admin" | "member" = "admin", tracker = trackerWith(), cache?: TrackerCache) {
  const bot = await makeClickUpBot({ role, tracker, cache });
  await bot.trackerSettingsRepo.setWorkspace(TEAM, "9", 0);
  return { ...bot, tracker };
}

async function open(tracker = trackerWith(), cache?: TrackerCache) {
  const bot = await setup("admin", tracker, cache);
  await bot.send("/clickup_notify", "topic");
  return bot;
}

// A menu with one list and one event type selected.
async function chosen(tracker = trackerWith()) {
  const bot = await open(tracker);
  await bot.tap("Backlog");
  await bot.tap("Tipos de aviso");
  await bot.tap("Comentarios");
  await bot.tap("Volver");
  return bot;
}

const called = (tracker: ReturnType<typeof fakeTaskTracker>, name: string) =>
  tracker.seen.filter(([method]) => method === name);
const labels = (bot: { menu: { buttons: Array<{ text: string }> } }) => bot.menu.buttons.map((b) => b.text);
const stored = async (bot: Awaited<ReturnType<typeof setup>>, key: string) =>
  (await bot.trackerSelectionRepo.get(TEAM, key)).map((e) => `${e.kind}:${e.id}`).sort();
// What the menu shows, and what is in force.
const selected = (bot: Awaited<ReturnType<typeof setup>>) => stored(bot, "9#draft:42");
const live = (bot: Awaited<ReturnType<typeof setup>>) => stored(bot, "9");

describe("/clickup_notify", () => {
  it("shows folders and lists with nothing selected, and creates nothing yet", async () => {
    const bot = await open();
    expect(labels(bot)).toEqual(["⬜ 📂 Web", "›", "⬜ 📄 Backlog", "Tipos de aviso", "✅ Listo"]);
    expect(await selected(bot)).toEqual([]);
    expect(called(bot.tracker, "createWebhook")).toEqual([]);
  });

  it("selects a folder, leaves a list of it out, and picks event types", async () => {
    const bot = await open();
    await bot.tap("Web");
    await bot.tap("›");
    expect(labels(bot)).toEqual(["✅ 📂 Toda la carpeta", "✅ 📄 Sprint", "✅ 📄 Old", "‹ Volver"]);
    await bot.tap("Old");
    expect(labels(bot)).toContain("⬜ 📄 Old");
    expect(await selected(bot)).toEqual(["excluded:32", "folder:30"]);

    await bot.tap("Volver");
    await bot.tap("Tipos de aviso");
    expect(labels(bot)).toEqual([
      "⬜ Tareas creadas",
      "⬜ Asignaciones",
      "⬜ Comentarios",
      "⬜ En revisión",
      "⬜ Completadas",
      "‹ Volver",
    ]);
    await bot.tap("Comentarios");
    expect(await selected(bot)).toEqual(["event:commented", "excluded:32", "folder:30"]);
    // Unselecting the folder forgets what was left out of it.
    await bot.tap("Volver");
    await bot.tap("Web");
    expect(await selected(bot)).toEqual(["event:commented"]);
  });

  it("follows a list again after it was left out of a folder and then moved", async () => {
    let folders = FOLDERS;
    let lists = LISTS;
    const bot = await open(trackerWith({ listFolders: async () => folders, listTaskLists: async () => lists }));
    await bot.tap("Web");
    await bot.tap("›");
    await bot.tap("Old");
    folders = [{ id: "30", name: "Web", lists: [{ id: "31", name: "Sprint" }] }];
    lists = [{ id: "32", name: "Old", space: "Product", folder: null }];
    await bot.tap("Volver");
    await bot.tap("Old");
    expect(await selected(bot)).toEqual(["folder:30", "list:32"]);
  });

  it("keeps a folder name from mentioning people or sending commands", async () => {
    const folders = [{ id: "30", name: "@all /setup", lists: [] }];
    const bot = await open(trackerWith({ listFolders: async () => folders }));
    await bot.tap("›");
    expect(bot.menu.text).toContain("@\u200ball /\u200bsetup");
  });

  it("pages through more folders and lists than one message holds", async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: String(100 + i), name: `L${i}`, space: "P", folder: null }));
    const bot = await open(trackerWith({ listFolders: async () => [], listTaskLists: async () => many }));
    expect(labels(bot).filter((l) => l.includes("📄"))).toHaveLength(8);
    await bot.tap("Siguiente");
    await bot.tap("Siguiente");
    expect(labels(bot).filter((l) => l.includes("📄"))).toEqual(["⬜ 📄 L16", "⬜ 📄 L17", "⬜ 📄 L18", "⬜ 📄 L19"]);
    await bot.tap("L19");
    expect(labels(bot)).toContain("✅ 📄 L19");
  });

  it("creates a Workspace webhook on done and confirms what will be announced", async () => {
    const bot = await chosen();
    await bot.tap("Listo");
    expect(called(bot.tracker, "createWebhook")).toEqual([["createWebhook", 42, { workspaceId: "9", endpoint: ENDPOINT }]]);
    expect(await bot.trackerWebhookRepo.findByTeam(TEAM)).toEqual({
      teamId: TEAM,
      webhookId: "wh-1",
      workspaceId: "9",
      listId: "",
      threadId: 7,
      adminTelegramUserId: 42,
    });
    // The group is told the outcome; the person gets the rest alone.
    expect(bot.replies.at(-1)).toEqual({ chatId: GROUP_ID, to: 42, text: clickupCopy.notifyOnPrivate });
    expect(bot.chatPublisher.posted).toEqual([
      { chatId: GROUP_ID, threadId: 7, text: clickupCopy.announceOn("Ana") },
    ]);
    // It says who did it, never what is followed.
    expect(bot.chatPublisher.posted[0]?.text).toBe("🔔 Ana activó los avisos de ClickUp en este tema.");
    expect(clickupCopy.notifyOnPrivate).toContain("no incluyen el texto de los comentarios");

    // Nothing to tell the group when nothing changed.
    const before = bot.replies.length;
    await bot.tap("Listo");
    expect(bot.replies.slice(before)).toEqual([{ chatId: GROUP_ID, to: 42, text: clickupCopy.noChanges }]);
    expect(bot.chatPublisher.posted).toHaveLength(1);

    // Changing the selection keeps the webhook, and applies on done only.
    await bot.tap("Web");
    expect(await live(bot)).toEqual(["event:commented", "list:5"]);
    await bot.tap("Listo");
    expect(await live(bot)).toEqual(["event:commented", "folder:30", "list:5"]);
    expect(bot.chatPublisher.posted.at(-1)).toEqual({
      chatId: GROUP_ID,
      threadId: 7,
      text: clickupCopy.announceChanged("Ana"),
    });
    expect(called(bot.tracker, "createWebhook")).toHaveLength(1);
    expect(called(bot.tracker, "deleteWebhook")).toEqual([]);
  });

  it("checks on done that the webhook still works", async () => {
    let webhooks = [{ id: "wh-1", status: "suspended" }];
    let created = 0;
    const bot = await chosen(
      trackerWith({
        createWebhook: async () => ({ id: `wh-${(created += 1)}`, secret: "s" }),
        listWebhooks: async () => webhooks,
      }),
    );
    await bot.tap("Listo");
    await bot.tap("Listo");
    expect(called(bot.tracker, "reactivateWebhook")).toEqual([["reactivateWebhook", 42, { workspaceId: "9", webhookId: "wh-1" }]]);
    expect(created).toBe(1);

    // Gone from ClickUp, or made by another person: a new one takes its place.
    webhooks = [];
    await bot.tap("Listo");
    expect((await bot.trackerWebhookRepo.findByTeam(TEAM))?.webhookId).toBe("wh-2");
  });

  it("does not confirm a webhook it cannot check", async () => {
    let refuse = false;
    const bot = await chosen(
      trackerWith({
        listWebhooks: async () => {
          if (refuse) throw new TrackerWebhookRefusedError("role");
          return [];
        },
      }),
    );
    await bot.tap("Listo");
    refuse = true;
    await bot.tap("Listo");
    expect(bot.replies.at(-1)?.text).toBe(clickupCopy.notifyRoleRequired);
  });

  it("reads folders and lists once while the menu is in use, and again when reopened", async () => {
    const bot = await open(trackerWith(), createTtlCache(fakeClock(), 60_000));
    await bot.tap("Web");
    await bot.tap("›");
    await bot.tap("Old");
    await bot.tap("Volver");
    await bot.tap("Backlog");
    expect(called(bot.tracker, "listFolders")).toHaveLength(1);
    expect(called(bot.tracker, "listTaskLists")).toHaveLength(1);
    await bot.send("/clickup_notify", "topic");
    expect(called(bot.tracker, "listFolders")).toHaveLength(2);
  });

  it("shows the menu and its errors to the admin alone", async () => {
    const bot = await open();
    expect(bot.replies).toEqual([{ chatId: GROUP_ID, to: 42, text: clickupCopy.menu(1, 1) }]);

    const refused = await makeClickUpBot({ role: "admin", tracker: trackerWith(), noEphemeral: true });
    await refused.trackerSettingsRepo.setWorkspace(TEAM, "9", 0);
    await refused.send("/clickup_notify", "topic");
    // Never the menu in the open instead.
    expect(refused.replies).toEqual([{ chatId: GROUP_ID, text: clickupCopy.menuUnavailable }]);
  });

  it("ignores a menu left in the open", async () => {
    const bot = await open();
    await bot.press("cu:L:5:1:0", 42, false);
    expect(bot.answers).toEqual([clickupCopy.menuExpired]);
    expect(await selected(bot)).toEqual([]);
  });

  it("asks for a list and an event type before turning on", async () => {
    const bot = await open();
    await bot.tap("Listo");
    await bot.tap("Backlog");
    await bot.tap("Listo");
    expect(bot.answers.filter(Boolean)).toEqual([clickupCopy.nothingSelected, clickupCopy.noEventSelected]);
    expect(called(bot.tracker, "createWebhook")).toEqual([]);
  });

  it("starts an older setup from its list, and replaces its webhook only on done", async () => {
    const bot = await setup();
    await bot.trackerSettingsRepo.setDefaultList(TEAM, "9", { id: "5", name: "Backlog" }, 0);
    const old = { teamId: TEAM, webhookId: "wh-0", workspaceId: "9", listId: "5", threadId: 7, adminTelegramUserId: 1 };
    await bot.trackerWebhookRepo.save(old, "s", 0);
    await bot.send("/clickup_notify", "topic");
    expect(labels(bot)).toContain("✅ 📄 Backlog");
    expect(await selected(bot)).toHaveLength(6);
    expect(await bot.trackerWebhookRepo.findByTeam(TEAM)).toEqual(old);
    await bot.tap("Listo");
    expect(called(bot.tracker, "deleteWebhook")).toEqual([["deleteWebhook", 42, { workspaceId: "9", webhookId: "wh-0" }]]);
    expect((await bot.trackerWebhookRepo.findByTeam(TEAM))?.listId).toBe("");
  });

  it("is for admins, inside a topic", async () => {
    const member = await setup("member");
    await member.send("/clickup_notify", "topic");
    await member.send("/clickup_notify_off", "topic");
    expect(member.replies.map((r) => r.text)).toEqual([clickupCopy.adminOnly, clickupCopy.adminOnly]);
    await member.press("cu:L:5:1:0");
    await member.press("cu:ok");
    expect(member.answers).toEqual([clickupCopy.adminOnly, clickupCopy.adminOnly]);
    expect(await selected(member)).toEqual([]);

    const general = await setup();
    await general.send("/clickup_notify", "group");
    await general.send("/clickup_notify");
    expect(general.replies.map((r) => r.text)).toEqual([clickupCopy.notifyTopic, clickupCopy.notifyTopic]);

    for (const bot of [member, general]) expect(bot.tracker.seen).toEqual([]);
  });

  it("blames the ClickUp role or the server setting only when that is the cause", async () => {
    for (const [error, reply] of [
      [new TrackerWebhookRefusedError("role"), clickupCopy.notifyRoleRequired],
      [new TrackerWebhookRefusedError("endpoint"), clickupCopy.notifyEndpointRefused],
      [new TrackerUnavailableError("nope"), clickupCopy.notifyFailed],
    ] as const) {
      const bot = await chosen(
        trackerWith({
          createWebhook: async () => {
            throw error;
          },
        }),
      );
      await bot.tap("Listo");
      expect(bot.replies.at(-1)?.text).toBe(reply);
      expect(await bot.trackerWebhookRepo.findByTeam(TEAM)).toBeNull();
    }
    expect(clickupCopy.notifyFailed).not.toMatch(/propietario|administrador/);
  });
});

describe("webhook failure logs", () => {
  it("say why ClickUp refused to create or delete the webhook", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    let refuse = true;
    const bot = await chosen(
      trackerWith({
        createWebhook: async () => {
          if (refuse) throw new TrackerUnavailableError("nope", "clickup-400");
          return { id: "wh-1", secret: "s" };
        },
        deleteWebhook: async () => {
          throw new TrackerUnavailableError("nope", "webhook-not-found");
        },
      }),
    );
    await bot.trackerWebhookRepo.save(
      { teamId: TEAM, webhookId: "wh-0", workspaceId: "9", listId: "5", threadId: 7, adminTelegramUserId: 1 },
      "s",
      0,
    );
    await bot.tap("Listo");
    // The older webhook stays until the new one exists.
    expect((await bot.trackerWebhookRepo.findByTeam(TEAM))?.webhookId).toBe("wh-0");
    refuse = false;
    await bot.tap("Listo");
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
    const bot = await chosen();
    await bot.tap("Listo");
    await bot.send("/clickup_notify_off", "topic");
    expect(bot.tracker.seen.at(-1)).toEqual(["deleteWebhook", 42, { workspaceId: "9", webhookId: "wh-1" }]);
    expect(await bot.trackerWebhookRepo.findByTeam(TEAM)).toBeNull();
    expect(bot.replies.at(-1)).toEqual({ chatId: GROUP_ID, to: 42, text: clickupCopy.notifyOff });
    expect(bot.chatPublisher.posted.at(-1)).toMatchObject({ threadId: 7, text: clickupCopy.announceOff("Ana") });

    await bot.send("/clickup_notify_off", "topic");
    expect(bot.replies.at(-1)?.text).toBe(clickupCopy.notifyAlreadyOff);
  });

  it("turns off even when ClickUp does not delete the webhook, and says so", async () => {
    const tracker = trackerWith({
      deleteWebhook: async () => {
        throw new TrackerUnavailableError("not yours");
      },
    });
    const bot = await chosen(tracker);
    await bot.tap("Listo");
    await bot.send("/clickup_notify_off", "topic");
    expect(await bot.trackerWebhookRepo.findByTeam(TEAM)).toBeNull();
    expect(bot.replies.at(-1)?.text).toBe(clickupCopy.notifyOffKept);
  });
});
