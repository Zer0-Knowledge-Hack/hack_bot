import { env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createAesGcmCipher } from "../../src/adapters/crypto/aes-gcm-cipher";
import { parseKeyRing } from "../../src/adapters/crypto/key-ring";
import { createD1TrackerSettingsRepo } from "../../src/adapters/d1/clickup-settings-repo";
import { createD1TrackerWebhookRepo } from "../../src/adapters/d1/clickup-webhook-repo";
import { buildClickUp } from "../../src/composition";
import { asTeamId } from "../../src/domain/ids";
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
  const posts: Array<{ chat_id: number; message_thread_id: number; text: string; parse_mode?: string }> = [];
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
    expect(posts[0]?.text).toBe(`🆕 Ana creó una tarea\nShip @\u200ball now\n${LINK}`);
    expect(mcp.calls[0]).toEqual({ tool: "get_task", args: { taskId: "abc1" }, authorization: "Bearer admin-access" });
  });

  it("refuses a body larger than any event", async () => {
    const res = await deliver({ webhook_id: "w", padding: "x".repeat(70_000) }, "0".repeat(64));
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
    expect(posts.map((p) => p.text.split("\n")[0])).toEqual(["👤 Ana asignó una tarea a Beto"]);
  });

  it("announces a move to review or to a finished status", async () => {
    const { posts } = stubServices();
    await deliver(status("h-rev", "In Review", "custom"));
    await deliver(status("h-rev-es", "en revisión", "custom"));
    await deliver(status("h-done", "shipped", "done"));
    await deliver(status("h-closed", "complete", "closed"));
    expect(posts.map((p) => p.text.split("\n")[0])).toEqual([
      "👀 Ana envió una tarea a revisión",
      "👀 Ana envió una tarea a revisión",
      "✅ Ana completó una tarea",
      "✅ Ana completó una tarea",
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
      event("taskCommentPosted", item("h-comment", "comment", {})),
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
    expect(posts.map((p) => p.text)).toEqual([`🆕 Ana creó una tarea\n${LINK}`]);
  });

  it("stores the secret encrypted", async () => {
    const row = await env.DB.prepare("SELECT secret FROM clickup_webhooks WHERE webhook_id = 'wh-1'").first<{
      secret: ArrayBuffer;
    }>();
    expect(new TextDecoder().decode(new Uint8Array(row!.secret))).not.toContain(SECRET);
  });

  it("does not exist without the ClickUp configuration", async () => {
    expect((await deliver(event("taskCreated"), undefined, base)).status).toBe(404);
  });
});
