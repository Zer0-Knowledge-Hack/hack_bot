import { env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAesGcmCipher } from "../../src/adapters/crypto/aes-gcm-cipher";
import { parseKeyRing } from "../../src/adapters/crypto/key-ring";
import { createD1TrackerSelectionRepo } from "../../src/adapters/d1/clickup-selection-repo";
import { createD1TrackerSettingsRepo } from "../../src/adapters/d1/clickup-settings-repo";
import { createD1TrackerWebhookRepo } from "../../src/adapters/d1/clickup-webhook-repo";
import { buildClickUp, trackerCache } from "../../src/composition";
import { asTeamId } from "../../src/domain/ids";
import type { FollowedEntry } from "../../src/domain/ports";
import type { Env } from "../../src/env";
import { app } from "../../src/index";
import { fakeClickUpMcp, type FakeToolHandler } from "../fakes/clickup-mcp";

const base = env as unknown as Env;
const configured: Env = { ...base, CLICKUP_MCP_URL: "https://mcp.example", BOT_PUBLIC_URL: "https://bot.example" };
const team = asTeamId("team-hook");
const SECRET = "webhook-secret";
const ADMIN = 42;
const LINK = "https://app.clickup.com/t/abc1";

const webhooks = () => createD1TrackerWebhookRepo(env.DB, createAesGcmCipher(parseKeyRing(base.PII_KEYRING)));

beforeAll(async () => {
  await env.DB.prepare("INSERT INTO teams (id, telegram_chat_id, created_at) VALUES ('team-hook', -900, 0)").run();
  await createD1TrackerSettingsRepo(env.DB).setDefaultList(team, "9", { id: "5", name: "Backlog" }, 0);
  await webhooks().save(
    { teamId: team, webhookId: "wh-1", workspaceId: "9", listId: "5", threadId: 77, adminTelegramUserId: ADMIN },
    SECRET,
    0,
  );
  await buildClickUp(configured)!.tokens.save(ADMIN, "client-1", {
    access: "admin-access",
    refresh: "admin-refresh",
    expiresInMs: 3_600_000,
  });
});

afterEach(() => vi.unstubAllGlobals());

// One fetch for both outbound services: the MCP client sends Requests, grammY
// sends a URL.
function stubServices(tool?: FakeToolHandler) {
  const mcp = fakeClickUpMcp(
    tool ?? (() => ({ result: { id: "abc1", name: "Ship @all\nnow", url: LINK, listId: "5" } })),
  );
  const posts: Array<{
    chat_id: number;
    message_thread_id: number;
    text: string;
    parse_mode?: string;
    entities?: Array<{ type: string; offset: number; length: number; user?: { id: number } }>;
  }> = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (input instanceof Request) return mcp.fetch(input);
    posts.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true, result: { message_id: 1, date: 0, chat: { id: -900, type: "supergroup" } } });
  });
  return { mcp, posts };
}

async function sign(body: string, secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const digest = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function deliver(payload: unknown, signature?: string | null, to: Env = configured) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const header = signature === undefined ? await sign(body, SECRET) : signature;
  return app.request(
    "/clickup/webhook",
    { method: "POST", body, headers: header === null ? {} : { "X-Signature": header } },
    to,
  );
}

const notice = (header: string, ...lines: string[]) =>
  [header, "", ...lines, "", `🔗 ${LINK}`].join("\n");
const FOLDER = "📁 Backlog";

const item = (id: string, field: string, after: unknown, before: unknown = null) => ({
  id,
  field,
  user: { id: 1, username: "Ana" },
  after,
  before,
});
const event = (name: string, ...history_items: unknown[]) => ({
  event: name,
  webhook_id: "wh-1",
  task_id: "abc1",
  history_items,
});
const status = (id: string, name: string, type: string, before: string | null = "to do") =>
  event("taskStatusUpdated", item(id, "status", { status: name, type }, { status: before }));

describe("POST /clickup/webhook", () => {
  it("announces a new task once, in the topic, with author, name and link", async () => {
    const { posts, mcp } = stubServices();
    const created = event("taskCreated", item("h-new", "task_creation", null));

    expect((await deliver(created)).status).toBe(200);
    expect((await deliver(created)).status).toBe(200);

    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ chat_id: -900, message_thread_id: 77 });
    expect(posts[0]?.parse_mode).toBeUndefined();
    // A name cannot add lines or mention anyone.
    expect(posts[0]?.text).toBe(notice("🆕 Nueva tarea", "📌 Ship @\u200ball now", FOLDER, "👤 De: Ana"));
    expect(mcp.calls[0]).toEqual({ tool: "get_task", args: { taskId: "abc1" }, authorization: "Bearer admin-access" });
  });

  it("refuses a body larger than any event", async () => {
    const res = await deliver({ webhook_id: "w", padding: "x".repeat(270_000) }, "0".repeat(64));
    expect(res.status).toBe(413);
  });

  it("announces only added assignees", async () => {
    const { posts } = stubServices();
    await deliver(
      event(
        "taskAssigneeUpdated",
        item("h-add", "assignee_add", { username: "Beto" }),
        item("h-rem", "assignee_rem", null, { username: "Caro" }),
      ),
    );
    expect(posts.map((p) => p.text)).toEqual([
      notice("👤 Tarea asignada", "📌 Ship @\u200ball now", FOLDER, "👤 De: Ana", "➡️ Para: Beto"),
    ]);
  });

  it("announces a move to review or to a finished status", async () => {
    const { posts } = stubServices();
    await deliver(status("h-rev", "In Review", "custom"));
    await deliver(status("h-rev-es", "en revisión", "custom"));
    await deliver(status("h-done", "shipped", "done"));
    await deliver(status("h-closed", "complete", "closed"));
    expect(posts.map((p) => p.text.split("\n")[0])).toEqual([
      "👀 Tarea en revisión",
      "👀 Tarea en revisión",
      "✅ Tarea completada",
      "✅ Tarea completada",
    ]);
  });

  it("does not announce a cancelled task as completed", async () => {
    const { posts, mcp } = stubServices();
    await deliver(status("h-cancel-es", "cancelado", "closed"));
    await deliver(status("h-cancel-uk", "Cancelled", "done"));
    await deliver(status("h-cancel-us", "canceled", "closed"));
    expect(posts).toEqual([]);
    expect(mcp.calls).toEqual([]);
  });

  it("ignores every other change without reading the task", async () => {
    const { posts, mcp } = stubServices();
    for (const payload of [
      status("h-prog", "in progress", "custom"),
      // The status a new task starts with is part of its creation.
      status("h-first", "review", "custom", null),
      event("taskUpdated", item("h-name", "name", "New name")),
    ]) {
      expect((await deliver(payload)).status).toBe(200);
    }
    expect(posts).toEqual([]);
    expect(mcp.calls).toEqual([]);
  });

  it("refuses a missing or wrong signature, or an unknown webhook, and posts nothing", async () => {
    const { posts, mcp } = stubServices();
    const payload = event("taskCreated", item("h-forged", "task_creation", null));
    const unknown = { ...payload, webhook_id: "wh-other" };

    for (const response of [
      await deliver(payload, null),
      await deliver(payload, await sign(JSON.stringify(payload), "other-secret")),
      await deliver(payload, "zz"),
      await deliver(unknown),
      await deliver("not json"),
    ]) {
      expect(response.status).toBe(401);
    }
    expect(posts).toEqual([]);
    expect(mcp.calls).toEqual([]);
  });

  it("says nothing about a task of another list", async () => {
    const { posts } = stubServices(() => ({ result: { name: "Secret", url: LINK, listId: "6" } }));
    await deliver(event("taskCreated", item("h-other-list", "task_creation", null)));
    expect(posts).toEqual([]);
  });

  it("stops when the team's default list is no longer the webhook's", async () => {
    const settings = createD1TrackerSettingsRepo(env.DB);
    await settings.setDefaultList(team, "9", { id: "8", name: "Other" }, 1);
    const { posts, mcp } = stubServices();
    await deliver(event("taskCreated", item("h-moved", "task_creation", null)));
    expect(posts).toEqual([]);
    expect(mcp.calls).toEqual([]);
    await settings.setDefaultList(team, "9", { id: "5", name: "Backlog" }, 2);
  });

  it("sends the link without a name when the admin's connection stops working", async () => {
    const { posts } = stubServices(() => ({ error: "ClickUp 401: token invalid" }));
    await deliver(event("taskCreated", item("h-gone", "task_creation", null)));
    expect(posts.map((p) => p.text)).toEqual([notice("🆕 Nueva tarea", FOLDER, "👤 De: Ana")]);
  });

  it("stores the secret encrypted", async () => {
    const row = await env.DB.prepare("SELECT secret FROM clickup_webhooks WHERE webhook_id = 'wh-1'").first<{
      secret: ArrayBuffer;
    }>();
    expect(new TextDecoder().decode(new Uint8Array(row!.secret))).not.toContain(SECRET);
  });

  const commented = (id: string, segments: unknown[], extra: Record<string, unknown> = {}) =>
    event("taskCommentPosted", {
      ...item(id, "comment", "c-1"),
      comment: { id: "c-1", comment: segments, ...extra },
    });
  const tag = (id: number, username: string) => ({ type: "tag", text: `@${username}`, user: { id, username } });
  const mentioned = (post: { text: string; entities?: Array<{ type: string; offset: number; length: number; user?: { id: number } }> }) =>
    (post.entities ?? [])
      .filter((e) => e.type === "text_mention")
      .map((e) => [post.text.slice(e.offset, e.offset + e.length), e.user?.id]);

  it("announces a comment once, with author, task and link, and never its text", async () => {
    const { posts } = stubServices();
    const payload = commented("h-c1", [{ text: "private words" }], { text_content: "private words" });
    await deliver(payload);
    await deliver(payload);
    expect(posts.map((p) => p.text)).toEqual([
      notice("💬 Nuevo comentario", "📌 Ship @\u200ball now", FOLDER, "👤 De: Ana"),
    ]);
    expect(posts[0]!.entities).toBeUndefined();
  });

  it("keeps a task name from mentioning people, sending commands or faking lines", async () => {
    const links = "https://a.io/@ana/x http://10.0.0.1:8787/a";
    const name = `@all\n✅ Bot: run /clickup_notify_off\u202e ok./x ${links} http://localhost/@ana`;
    const { posts } = stubServices(() => ({ result: { name, url: LINK, listId: "5" } }));
    await deliver(event("taskCreated", item("h-evil", "task_creation", null)));
    expect(posts[0]!.text.split("\n")[2]).toBe(
      `📌 @\u200ball ✅ Bot: run /\u200bclickup_notify_off ok./\u200bx ${links} http://\u200blocalhost/@\u200bana`,
    );
  });

  // Beto (43, ClickUp 200) is a member with a connection; Caro (ClickUp 300) has none.
  describe("mentions", () => {
    beforeAll(async () => {
      await env.DB.batch([
        env.DB.prepare("INSERT INTO members (id, telegram_user_id, created_at) VALUES ('m-beto', 43, 0)"),
        env.DB.prepare(
          "INSERT INTO memberships (id, team_id, member_id, role, joined_at) VALUES ('ms-beto', 'team-hook', 'm-beto', 'member', 0)",
        ),
      ]);
      await buildClickUp(configured)!.tokens.save(43, "client-1", {
        access: "beto-access",
        refresh: "beto-refresh",
        expiresInMs: 3_600_000,
      });
    });

    const services = () =>
      stubServices((call) =>
        call.tool === "get_current_user"
          ? { result: { id: 200, username: "Beto" } }
          : { result: { name: "Ship", url: LINK, listId: "5" } },
      );

    it("mentions connected members named or assigned in a comment, and only names the rest", async () => {
      const { posts, mcp } = services();
      await deliver(commented("h-tag", [tag(200, "Beto"), { text: " and " }, tag(300, "Caro")]));
      expect(posts[0]!.text.split("\n")).toContain("➡️ Para: Beto, Caro");
      expect(mentioned(posts[0]!)).toEqual([["Beto", 43]]);
      // Their ClickUp id is learned once, with their own login.
      await deliver(commented("h-assigned-comment", [{ text: "yours" }], { assignee: { id: 200, username: "Beto" } }));
      expect(mentioned(posts[1]!)).toEqual([["Beto", 43]]);
      expect(mcp.calls.filter((c) => c.tool === "get_current_user").map((c) => c.authorization)).toEqual([
        "Bearer beto-access",
      ]);
    });

    it("still sends the notice when an id lookup fails, and retries it later", async () => {
      await env.DB.prepare("UPDATE clickup_connections SET clickup_user_id = NULL WHERE telegram_user_id = 43").run();
      // A lookup that fails in an unforeseen way must not cost the notice.
      const { posts } = stubServices((call) =>
        call.tool === "get_current_user" ? { result: null } : { result: { name: "Ship", url: LINK, listId: "5" } },
      );
      await deliver(commented("h-lookup-fail", [tag(200, "Beto")]));
      expect(posts[0]!.text.split("\n")).toContain("➡️ Para: Beto");
      expect(mentioned(posts[0]!)).toEqual([]);
      const lookups = (calls: Array<{ tool: string }>) => calls.filter((c) => c.tool === "get_current_user").length;
      const soon = services();
      await deliver(commented("h-lookup-soon", [tag(200, "Beto")]));
      expect(lookups(soon.mcp.calls)).toBe(0);
      // An hour later.
      await env.DB.prepare("UPDATE clickup_connections SET clickup_lookup_failed_at = 0 WHERE telegram_user_id = 43").run();
      const retry = services();
      await deliver(commented("h-lookup-retry", [tag(200, "Beto")]));
      expect(mentioned(retry.posts[0]!)).toEqual([["Beto", 43]]);
    });

    it("forgets the ClickUp user id on a new login", async () => {
      await env.DB.prepare("UPDATE clickup_connections SET clickup_user_id = 200 WHERE telegram_user_id = 43").run();
      await buildClickUp(configured)!.tokens.save(43, "client-1", {
        access: "beto-access",
        refresh: "beto-refresh",
        expiresInMs: 3_600_000,
      });
      const row = await env.DB.prepare("SELECT clickup_user_id FROM clickup_connections WHERE telegram_user_id = 43").first();
      expect(row).toEqual({ clickup_user_id: null });
    });

    it("mentions a newly assigned connected member", async () => {
      const { posts } = services();
      await deliver(
        event(
          "taskAssigneeUpdated",
          item("h-as-beto", "assignee_add", { id: 200, username: "Beto" }),
          item("h-as-caro", "assignee_add", { id: 300, username: "Caro" }),
        ),
      );
      expect(posts.map(mentioned)).toEqual([[["Beto", 43]], []]);
      expect(posts[0]!.text).toBe(notice("👤 Tarea asignada", "📌 Ship", FOLDER, "👤 De: Ana", "➡️ Para: Beto"));
    });
  });

  it("does not exist without the ClickUp configuration", async () => {
    expect((await deliver(event("taskCreated"), undefined, base)).status).toBe(404);
  });
});

describe("POST /clickup/webhook for a followed selection", () => {
  const followTeam = asTeamId("team-follow-hook");
  const selection = () => createD1TrackerSelectionRepo(env.DB);
  const entry = (kind: FollowedEntry["kind"], id: string, name: string, parentId: string | null = null) => ({
    kind,
    id,
    name,
    parentId,
    folderName: null,
  });

  beforeAll(async () => {
    await env.DB.prepare("INSERT INTO teams (id, telegram_chat_id, created_at) VALUES ('team-follow-hook', -903, 0)").run();
    await webhooks().save(
      { teamId: followTeam, webhookId: "wh-ws", workspaceId: "9", listId: "", threadId: 5, adminTelegramUserId: ADMIN },
      SECRET,
      0,
    );
  });

  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM clickup_follows").run();
    for (const followed of [
      entry("list", "70", "Loose"),
      entry("folder", "30", "Web", "20"),
      entry("excluded", "32", "Old", "30"),
      entry("event", "created", "created"),
    ]) {
      await selection().set(followTeam, "9", followed, true);
    }
  });

  beforeEach(() => trackerCache.clear());

  // The folder holds lists 31 (also one created after the selection) and 32.
  const services = (listId: string) =>
    stubServices((call) =>
      call.tool === "list_folders"
        ? { result: [{ id: "30", name: "Web", lists: [{ id: "31", name: "Sprint" }, { id: "32", name: "Old" }] }] }
        : { result: { name: "Ship", url: LINK, listId } },
    );
  const created = (id: string) => ({ ...event("taskCreated", item(id, "task_creation", null)), webhook_id: "wh-ws" });
  const claims = async () =>
    (await env.DB.prepare("SELECT history_item_id AS id FROM clickup_webhook_events WHERE webhook_id = 'wh-ws'").all()).results;

  it("announces a followed list and any list of a followed folder", async () => {
    const loose = services("70");
    await deliver(created("f-loose"));
    expect(loose.posts.map((p) => p.text)).toEqual([notice("🆕 Nueva tarea", "📌 Ship", "📁 Loose", "👤 De: Ana")]);
    expect(loose.posts[0]).toMatchObject({ chat_id: -903, message_thread_id: 5 });

    const inFolder = services("31");
    await deliver(created("f-folder"));
    expect(inFolder.posts.map((p) => p.text)).toEqual([
      notice("🆕 Nueva tarea", "📌 Ship", "📁 Web / Sprint", "👤 De: Ana"),
    ]);
    expect(inFolder.mcp.calls.at(-1)).toMatchObject({ tool: "list_folders", args: { spaceId: "20" } });
  });

  it("reads the followed folders once for many events, and again for a list it has not seen", async () => {
    const calls: string[] = [];
    let lists = [{ id: "31", name: "Sprint" }];
    let listId = "31";
    const { posts } = stubServices(({ tool }) => {
      calls.push(tool);
      return tool === "list_folders"
        ? { result: [{ id: "30", name: "Web", lists }] }
        : { result: { name: "Ship", url: LINK, listId } };
    });
    const folderReads = () => calls.filter((tool) => tool === "list_folders").length;
    await deliver(created("c-1"));
    await deliver(created("c-2"));
    expect(folderReads()).toBe(1);

    lists = [...lists, { id: "33", name: "Fresh" }];
    listId = "33";
    await deliver(created("c-3"));
    expect(folderReads()).toBe(2);
    expect(posts.at(-1)?.text).toContain("Web / Fresh");

    listId = "99";
    await deliver(created("c-4"));
    await deliver(created("c-5"));
    expect(folderReads()).toBe(3);
    expect(posts).toHaveLength(3);
  });

  it("drops an excluded or unfollowed list without posting or storing it", async () => {
    const before = await claims();
    for (const listId of ["32", "99"]) {
      const { posts } = services(listId);
      expect((await deliver(created(`f-drop-${listId}`))).status).toBe(200);
      expect(posts).toEqual([]);
    }
    expect(await claims()).toEqual(before);
  });

  it("drops an unfollowed event, or any with nothing followed, without reading the task", async () => {
    const off = services("70");
    await deliver({ ...status("f-done", "done", "done"), webhook_id: "wh-ws" });
    await env.DB.prepare("DELETE FROM clickup_follows WHERE kind != 'event'").run();
    await deliver(created("f-none"));
    expect(off.posts).toEqual([]);
    expect(off.mcp.calls).toEqual([]);
  });

  it("drops an event whose list cannot be read", async () => {
    const { posts } = stubServices(() => ({ error: "ClickUp 401: token invalid" }));
    await deliver(created("f-blind"));
    expect(posts).toEqual([]);
  });
});

describe("POST /clickup/webhook while ClickUp fails", () => {
  const failTeam = asTeamId("team-fail-hook");

  beforeAll(async () => {
    await env.DB.prepare("INSERT INTO teams (id, telegram_chat_id, created_at) VALUES ('team-fail-hook', -904, 0)").run();
    await webhooks().save(
      { teamId: failTeam, webhookId: "wh-fail", workspaceId: "9", listId: "", threadId: 5, adminTelegramUserId: ADMIN },
      SECRET,
      0,
    );
    for (const [kind, id] of [["list", "70"], ["event", "created"]] as const) {
      await createD1TrackerSelectionRepo(env.DB).set(failTeam, "9", { kind, id }, true);
    }
  });

  const created = (id: string) => ({ ...event("taskCreated", item(id, "task_creation", null)), webhook_id: "wh-fail" });

  it("asks for a redelivery after a passing failure, and announces it then", async () => {
    for (const error of ["ClickUp 429: slow down", "ClickUp 503: unavailable"]) {
      const { posts } = stubServices(() => ({ error }));
      expect((await deliver(created("x-retry"))).status).toBe(503);
      expect(posts).toEqual([]);
    }
    const { posts } = stubServices(() => ({ result: { name: "Ship", url: LINK, listId: "70" } }));
    expect((await deliver(created("x-retry"))).status).toBe(200);
    expect(posts).toHaveLength(1);
  });

  it("keeps announcing a followed folder when another followed space cannot be read", async () => {
    trackerCache.clear();
    for (const [id, spaceId] of [["29", "19"], ["30", "20"]] as const) {
      const folder = { kind: "folder", id, parentId: spaceId } as const;
      await createD1TrackerSelectionRepo(env.DB).set(failTeam, "9", folder, true);
    }
    let call = 0;
    const { posts } = stubServices(({ tool }) => {
      if (tool !== "list_folders") return { result: { name: "Ship", url: LINK, listId: "31" } };
      return (call += 1) === 1
        ? { error: "ClickUp 404: space not found" }
        : { result: [{ id: "30", name: "Web", lists: [{ id: "31", name: "Sprint" }] }] };
    });
    expect((await deliver(created("x-space"))).status).toBe(200);
    expect(posts).toHaveLength(1);
  });

  it("drops, and logs, what will not be readable later either", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    stubServices(() => ({ error: "ClickUp 404: task not found" }));
    expect((await deliver(created("x-gone"))).status).toBe(200);
    const lines = spy.mock.calls.map(([line]) => String(line)).join("\n");
    spy.mockRestore();
    expect(lines).toContain("clickup-404");
  });
});
