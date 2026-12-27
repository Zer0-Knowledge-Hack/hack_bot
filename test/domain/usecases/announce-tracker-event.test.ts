import { describe, expect, it } from "vitest";
import { announceTrackerEvent, type AnnounceTrackerEventDeps } from "../../../src/domain/usecases/announce-tracker-event";
import { asTeamId } from "../../../src/domain/ids";
import type { TrackerWebhook } from "../../../src/domain/ports";
import { fakeClock } from "../../fakes";

const teamId = asTeamId("team-1");
const webhook: TrackerWebhook = {
  teamId,
  webhookId: "wh-1",
  workspaceId: "9",
  listId: "5",
  threadId: 7,
  adminTelegramUserId: 42,
};
const event = {
  webhookId: "wh-1",
  taskId: "abc1",
  changes: [
    { historyItemId: "h1", actor: "Ana", kind: "assigned" as const, assignee: "Beto", people: [{ id: 200, name: "Beto" }] },
  ],
};

function makeDeps(
  connected: Array<{ telegramUserId: number; trackerUserId: number | null }>,
  currentUser: () => Promise<unknown> = () => new Promise(() => {}),
) {
  const kept: Promise<unknown>[] = [];
  const failed: number[] = [];
  const saved: Array<[number, number]> = [];
  const lookups: number[] = [];
  const sent: Array<{ mentions: number[] }> = [];
  const deps = {
    tracker: {
      getTask: async () => ({ name: "Ship", url: "https://app.clickup.com/t/abc1", listId: "5" }),
      currentUser: (userId: number) => {
        lookups.push(userId);
        return currentUser();
      },
    },
    trackerIdentityRepo: {
      listConnected: async () => connected,
      saveTrackerUserId: async (telegramUserId: number, id: number) => void saved.push([telegramUserId, id]),
      markLookupFailed: async (telegramUserId: number) => void failed.push(telegramUserId),
    },
    keepAlive: (task: Promise<unknown>) => void kept.push(task),
    trackerWebhookRepo: { claimEvent: async () => true },
    trackerSettingsRepo: { get: async () => ({ workspaceId: "9", listId: "5", listName: "Backlog" }) },
    teamRepo: { get: async () => ({ chatId: -900 }) },
    alertSender: {
      send: async (_chat: number, _thread: number, _text: string, spans: Array<{ type: string; telegramUserId?: number }> = []) => {
        sent.push({ mentions: spans.flatMap((s) => (s.type === "mention" ? [s.telegramUserId!] : [])) });
      },
    },
    clock: fakeClock(),
    logger: { log: () => {} },
    sleep: async () => {},
  } as unknown as AnnounceTrackerEventDeps;
  return { deps, lookups, sent, kept, failed, saved };
}

describe("announceTrackerEvent mentions", () => {
  it("sends the notice without the mention when an id lookup takes too long", async () => {
    const { deps, sent } = makeDeps([{ telegramUserId: 43, trackerUserId: null }]);
    expect(await announceTrackerEvent(webhook, event, deps)).toEqual({ kind: "handled", announced: 1 });
    expect(sent).toEqual([{ mentions: [] }]);
  });

  it("looks nobody up when everyone to mention is already known", async () => {
    const { deps, lookups, sent } = makeDeps([
      { telegramUserId: 43, trackerUserId: 200 },
      { telegramUserId: 44, trackerUserId: null },
    ]);
    await announceTrackerEvent(webhook, event, deps);
    expect(lookups).toEqual([]);
    expect(sent).toEqual([{ mentions: [43] }]);
  });

  it("sends the notice when the connected members cannot be read", async () => {
    const { deps, sent } = makeDeps([]);
    deps.trackerIdentityRepo.listConnected = async () => {
      throw new Error("D1 down");
    };
    expect(await announceTrackerEvent(webhook, event, deps)).toEqual({ kind: "handled", announced: 1 });
    expect(sent).toEqual([{ mentions: [] }]);
  });

  it("keeps a late lookup running so that its id is saved", async () => {
    let answer: (user: unknown) => void = () => {};
    const { deps, kept, saved } = makeDeps(
      [{ telegramUserId: 43, trackerUserId: null }],
      () => new Promise((resolve) => (answer = resolve)),
    );
    await announceTrackerEvent(webhook, event, deps);
    answer({ id: 200, username: "Beto" });
    expect(kept).toHaveLength(1);
    await Promise.all(kept);
    expect(saved).toEqual([[43, 200]]);
  });

  it("remembers a failed lookup", async () => {
    const { deps, failed, kept } = makeDeps([{ telegramUserId: 43, trackerUserId: null }], async () => {
      throw new Error("broken login");
    });
    deps.sleep = () => new Promise(() => {});
    await announceTrackerEvent(webhook, event, deps);
    await Promise.all(kept);
    expect(failed).toEqual([43]);
  });
});
