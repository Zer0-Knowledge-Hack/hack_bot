import { describe, expect, it } from "vitest";
import { createClickUpTaskTracker } from "../../../src/adapters/clickup/mcp-task-tracker";
import {
  TrackerNotConnectedError,
  TrackerRateLimitedError,
  TrackerUnavailableError,
  TrackerWebhookRefusedError,
  TrackerWriteUncertainError,
} from "../../../src/domain/errors";
import { fakeClickUpMcp, type FakeToolHandler } from "../../fakes/clickup-mcp";

function make(handler: FakeToolHandler, options?: Parameters<typeof fakeClickUpMcp>[1]) {
  const server = fakeClickUpMcp(handler, options);
  const tracker = createClickUpTaskTracker({
    serverUrl: "https://mcp.example",
    accessToken: async (telegramUserId) => `token-of-${telegramUserId}`,
    fetch: (request) => server.fetch(request),
  });
  return { server, tracker };
}

const failing = (error: string) => make(() => ({ error })).tracker;

describe("ClickUp MCP task tracker", () => {
  it("uses the caller's own access token on every request", async () => {
    const { server, tracker } = make(() => ({ result: { id: 7, username: "ana" } }));

    await expect(tracker.currentUser(42)).resolves.toEqual({ id: 7, username: "ana" });

    expect(server.requests.length).toBeGreaterThan(1);
    for (const request of server.requests) {
      expect(request.url).toBe("https://mcp.example/mcp");
      expect(request.authorization).toBe("Bearer token-of-42");
    }
  });

  it("sends nothing when the caller has no token", async () => {
    const server = fakeClickUpMcp(() => ({ result: {} }));
    const tracker = createClickUpTaskTracker({
      serverUrl: "https://mcp.example",
      accessToken: async () => {
        throw new TrackerNotConnectedError();
      },
      fetch: (request) => server.fetch(request),
    });

    await expect(tracker.currentUser(1)).rejects.toBeInstanceOf(TrackerNotConnectedError);
    expect(server.requests).toEqual([]);
  });

  it("treats a lost or refused ClickUp login as not connected", async () => {
    for (const error of [
      "ClickUp 401: Token invalid.",
      "The ClickUp login is gone. Ask the user to reconnect this server in their MCP client.",
      "ClickUp no longer accepts this login. Ask the user to reconnect this server in their MCP client.",
    ]) {
      await expect(failing(error).currentUser(1)).rejects.toBeInstanceOf(TrackerNotConnectedError);
    }
    const { tracker } = make(() => ({ result: [] }), { httpStatus: 401 });
    await expect(tracker.listWorkspaces(1)).rejects.toBeInstanceOf(TrackerNotConnectedError);
  });

  it("maps a 429 to a rate limit error", async () => {
    await expect(failing("ClickUp 429: Rate limit reached.").listWorkspaces(1)).rejects.toBeInstanceOf(
      TrackerRateLimitedError,
    );
  });

  it("maps other failures to unavailable, and an HTTP 429 to a rate limit", async () => {
    await expect(failing("ClickUp 500: boom.").listWorkspaces(1)).rejects.toBeInstanceOf(
      TrackerUnavailableError,
    );
    const down = make(() => ({ result: [] }), { httpStatus: 503 });
    await expect(down.tracker.listWorkspaces(1)).rejects.toBeInstanceOf(TrackerUnavailableError);
    const limited = make(() => ({ result: [] }), { httpStatus: 429 });
    await expect(limited.tracker.listWorkspaces(1)).rejects.toBeInstanceOf(TrackerRateLimitedError);
  });

  it("lists open tasks assigned to the given user only", async () => {
    const { server, tracker } = make(() => ({
      result: {
        tasks: [
          { id: "a", name: "Ship", status: "to do", url: "https://app.clickup.com/t/a", dueDate: "1798761600000" },
          { id: "b", name: "Rest", url: "https://app.clickup.com/t/b", dueDate: null },
        ],
        lastPage: false,
      },
    }));

    await expect(tracker.listOpenTasks(1, { workspaceId: "9", assigneeId: 7 })).resolves.toEqual({
      tasks: [
        { name: "Ship", status: "to do", url: "https://app.clickup.com/t/a", dueDate: 1798761600000 },
        { name: "Rest", status: null, url: "https://app.clickup.com/t/b", dueDate: null },
      ],
      hasMore: true,
    });
    expect(server.calls[0]).toMatchObject({
      tool: "search_tasks",
      args: { workspaceId: "9", assignees: [7], includeClosed: false, includeSubtasks: true },
    });
  });

  it("creates a task and returns its link", async () => {
    const { server, tracker } = make(() => ({
      result: { id: "n", name: "Fix", url: "https://app.clickup.com/t/n" },
    }));

    await expect(tracker.createTask(1, { listId: "5", name: "Fix" })).resolves.toEqual({
      name: "Fix",
      url: "https://app.clickup.com/t/n",
    });
    expect(server.calls).toHaveLength(1);
  });

  it("creates, deletes and reads through the webhook tools", async () => {
    const { server, tracker } = make(({ tool }) => ({
      result:
        tool === "create_webhook"
          ? { id: "wh", secret: "s" }
          : tool === "delete_webhook"
            ? { deleted: true }
            : { id: "t1", name: "Ship", status: "open", url: "https://app.clickup.com/t/t1", listId: "5" },
    }));
    const hook = { workspaceId: "9", listId: "5", endpoint: "https://bot.example/clickup/webhook" };

    await expect(tracker.createWebhook(1, hook)).resolves.toEqual({ id: "wh", secret: "s" });
    await tracker.deleteWebhook(1, { workspaceId: "9", webhookId: "wh" });
    await expect(tracker.getTask(1, "t1")).resolves.toEqual({
      name: "Ship",
      url: "https://app.clickup.com/t/t1",
      listId: "5",
    });
    expect(server.calls.map(({ tool, args }) => [tool, args])).toEqual([
      ["create_webhook", { ...hook, events: ["taskCreated", "taskAssigneeUpdated", "taskStatusUpdated", "taskCommentPosted"] }],
      ["delete_webhook", { workspaceId: "9", webhookId: "wh" }],
      ["get_task", { taskId: "t1" }],
    ]);
  });

  it("lists and reactivates webhooks, and tells when the role is missing", async () => {
    const { tracker, server } = make(({ tool }) => ({
      result: tool === "list_webhooks" ? [{ id: "wh", status: "suspended" }, { id: "old" }] : { id: "wh" },
    }));
    await expect(tracker.listWebhooks(1, "9")).resolves.toEqual([
      { id: "wh", status: "suspended" },
      { id: "old", status: null },
    ]);
    await tracker.reactivateWebhook(1, { workspaceId: "9", webhookId: "wh" });
    expect(server.calls.map(({ tool, args }) => [tool, args])).toEqual([
      ["list_webhooks", { workspaceId: "9" }],
      ["update_webhook", { workspaceId: "9", webhookId: "wh", reactivate: true }],
    ]);
    await expect(failing("Only Workspace owners and admins can use this tool.").listWebhooks(1, "9")).rejects.toMatchObject({
      reason: "role",
    });
  });

  it("tells why the server refused a webhook", async () => {
    const hook = { workspaceId: "9", listId: "5", endpoint: "https://bot.example/clickup/webhook" };
    const refusal = (error: string) => failing(error).createWebhook(1, hook).catch((err: unknown) => err);

    const endpoint = await refusal(
      "The endpoint is not an allowed destination. It must be an HTTPS URL listed exactly in MCP_WEBHOOK_ENDPOINTS.",
    );
    expect(endpoint).toBeInstanceOf(TrackerWebhookRefusedError);
    expect(endpoint).toMatchObject({ reason: "endpoint" });

    const role = await refusal("Only Workspace owners and admins can use this tool.");
    expect(role).toBeInstanceOf(TrackerWebhookRefusedError);
    expect(role).toMatchObject({ reason: "role" });

    const other = await refusal("ClickUp 400: Bad list.");
    expect(other).toBeInstanceOf(TrackerUnavailableError);
    // Turning notices off reports the same refusal as a plain failure.
    await expect(
      failing("Only Workspace owners and admins can use this tool.").deleteWebhook(1, { workspaceId: "9", webhookId: "wh" }),
    ).rejects.toBeInstanceOf(TrackerUnavailableError);
  });

  it("carries a reason code, never the server's text", async () => {
    const hook = { workspaceId: "9", webhookId: "wh" };
    const reasonOf = (tracker: ReturnType<typeof make>["tracker"]) =>
      tracker.deleteWebhook(1, hook).then(
        () => "resolved",
        (err: { reason?: string }) => err.reason,
      );

    expect(await reasonOf(failing("ClickUp 400: Bad list secret-name."))).toBe("clickup-400");
    expect(await reasonOf(failing("ClickUp 502: Bad Gateway."))).toBe("clickup-502");
    expect(await reasonOf(failing("Only Workspace owners and admins can use this tool."))).toBe("role");
    expect(await reasonOf(failing("The webhook was not found in the specified Workspace."))).toBe("webhook-not-found");
    expect(await reasonOf(failing("Something with secret-name in it"))).toBe("tool-error");
    expect(await reasonOf(make(() => ({ result: {} }), { httpStatus: 503 }).tracker)).toBe("mcp-503");
    expect(await reasonOf(make(() => ({ result: {} }), { dropToolCalls: true }).tracker)).toBe("no-answer");
  });

  it("reports an unanswered write as uncertain and never retries it", async () => {
    const lost = make(() => ({ result: {} }), { dropToolCalls: true });
    await expect(lost.tracker.createTask(1, { listId: "5", name: "Fix" })).rejects.toBeInstanceOf(
      TrackerWriteUncertainError,
    );
    expect(lost.server.calls).toHaveLength(1);

    await expect(
      failing("fetch failed A write may or may not have been applied. Check ClickUp before retrying.")
        .createTask(1, { listId: "5", name: "Fix" }),
    ).rejects.toBeInstanceOf(TrackerWriteUncertainError);
    await expect(failing("ClickUp 502: Bad Gateway.").createTask(1, { listId: "5", name: "Fix" })).rejects
      .toBeInstanceOf(TrackerWriteUncertainError);
  });

  it("reports a refused write as unavailable, not uncertain", async () => {
    await expect(failing("ClickUp 400: Bad list.").createTask(1, { listId: "5", name: "Fix" })).rejects
      .toBeInstanceOf(TrackerUnavailableError);
  });
});
