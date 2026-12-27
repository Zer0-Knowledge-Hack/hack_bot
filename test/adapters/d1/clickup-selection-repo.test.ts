import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { createD1TrackerSelectionRepo } from "../../../src/adapters/d1/clickup-selection-repo";
import { asTeamId } from "../../../src/domain/ids";

const team = asTeamId("team-follow");
const folder = { kind: "folder", id: "30", name: "Web", parentId: "20", folderName: null } as const;
const event = { kind: "event", id: "commented", name: "commented", parentId: null, folderName: null } as const;

beforeAll(async () => {
  await env.DB.prepare("INSERT INTO teams (id, telegram_chat_id, created_at) VALUES ('team-follow', -902, 0)").run();
});

describe("tracker selection", () => {
  it("starts empty, and sets and clears entries per workspace, idempotently", async () => {
    const repo = createD1TrackerSelectionRepo(env.DB);
    expect(await repo.get(team, "9")).toEqual([]);
    await repo.set(team, "9", folder, true);
    await repo.set(team, "9", folder, true);
    await repo.set(team, "9", event, true);
    expect(await repo.get(team, "9")).toHaveLength(2);
    expect(await repo.get(team, "9")).toEqual(expect.arrayContaining([folder, event]));
    expect(await repo.get(team, "10")).toEqual([]);
    await repo.set(team, "9", folder, false);
    await repo.set(team, "9", folder, false);
    expect(await repo.get(team, "9")).toEqual([event]);
  });
});
