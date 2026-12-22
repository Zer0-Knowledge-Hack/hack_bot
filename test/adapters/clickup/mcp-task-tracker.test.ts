import { describe, expect, it } from "vitest";
import { createClickUpTaskTracker } from "../../../src/adapters/clickup/mcp-task-tracker";
import {
  TrackerConfirmationError,
  TrackerNotConnectedError,
  TrackerRateLimitedError,
  TrackerUnavailableError,
  TrackerWriteUncertainError,
} from "../../../src/domain/errors";
import { fakeClickUpMcp, type FakeToolHandler } from "../../fakes/clickup-mcp";

const KEY = "k".repeat(32);

function make(handler: FakeToolHandler, options?: Parameters<typeof fakeClickUpMcp>[1]) {
  const server = fakeClickUpMcp(handler, options);
  return { server, tracker: createClickUpTaskTracker({ binding: server, key: KEY }) };
}

const failing = (error: string) => make(() => ({ error })).tracker;

describe("ClickUp MCP task tracker", () => {
  it("identifies the caller by Telegram user id on every request", async () => {
    const { server, tracker } = make(() => ({ result: { id: 7, username: "ana" } }));

    await expect(tracker.currentUser(42)).resolves.toEqual({ id: 7, username: "ana" });

    expect(server.requests.length).toBeGreaterThan(1);
    for (const request of server.requests) {
      expect(request.url).toBe("https://clickup-mcp/mcp");
      expect(request.user).toBe("telegram:42");
      expect(request.authorization).toBe(`Bearer ${KEY}`);
    }
  });

  it("maps a not-connected answer to a domain error carrying the link", async () => {
    const tracker = failing(
      "ClickUp account not connected. Ask the user to open this link within 10 minutes, authorize, and send back here the confirmation code the page shows: https://app.clickup.com/api?client_id=x&state=y",
    );

    const err = await tracker.currentUser(1).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(TrackerNotConnectedError);
    expect((err as TrackerNotConnectedError).connectUrl).toBe(
      "https://app.clickup.com/api?client_id=x&state=y",
    );
    expect((err as Error).message).not.toContain("https://");
  });

  it("treats a ClickUp 401 as not connected", async () => {
    await expect(failing("ClickUp 401: Token invalid.").currentUser(1)).rejects.toBeInstanceOf(
      TrackerNotConnectedError,
    );
  });

  it("maps a 429 to a rate limit error", async () => {
    await expect(failing("ClickUp 429: Rate limit reached.").listWorkspaces(1)).rejects.toBeInstanceOf(
      TrackerRateLimitedError,
    );
  });

  it("maps other failures and a refused key to unavailable", async () => {
    await expect(failing("ClickUp 500: boom.").listWorkspaces(1)).rejects.toBeInstanceOf(
      TrackerUnavailableError,
    );
    const { tracker } = make(() => ({ result: [] }), { httpStatus: 401 });
    await expect(tracker.listWorkspaces(1)).rejects.toBeInstanceOf(TrackerUnavailableError);
  });

  it("maps a refused confirmation code", async () => {
    await expect(
      failing("Wrong confirmation code. Too many wrong codes discard the pending connection.")
        .confirmConnection(1, "ABCDE-12345"),
    ).rejects.toBeInstanceOf(TrackerConfirmationError);
    await expect(
      failing("There is no pending connection to confirm: it expired.").confirmConnection(1, "ABCDE-12345"),
    ).rejects.toBeInstanceOf(TrackerConfirmationError);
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
