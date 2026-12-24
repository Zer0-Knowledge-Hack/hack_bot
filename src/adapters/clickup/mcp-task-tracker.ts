// TaskTracker over the ClickUp MCP server (Streamable HTTP). Each request
// carries the calling person's own access token, so one client is created per
// user and request. The tool list is fixed: no model chooses tools.

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  TrackerNotConnectedError,
  TrackerRateLimitedError,
  TrackerUnavailableError,
  TrackerWebhookRefusedError,
  TrackerWriteUncertainError,
} from "../../domain/errors";
import type { TaskTracker, TrackerWebhooks } from "../../domain/ports";

const TIMEOUT_MS = 20_000;

// The only events the bot can announce.
const WEBHOOK_EVENTS = ["taskCreated", "taskAssigneeUpdated", "taskStatusUpdated"];

type Tool =
  | "get_current_user"
  | "list_workspaces"
  | "list_lists"
  | "search_tasks"
  | "create_task"
  | "create_webhook"
  | "delete_webhook"
  | "get_task";

export interface ClickUpTaskTrackerOptions {
  serverUrl: string;
  accessToken(telegramUserId: number): Promise<string>;
  fetch(request: Request): Promise<Response>;
}

// The server reports failures as tool error text; these are its documented
// prefixes (clickup-mcp docs/usage.md "Errors" and its login).
function toDomainError(message: string, write: boolean, tool: Tool): Error {
  if (/^(ClickUp 401|The ClickUp login is gone|ClickUp no longer accepts this login)/.test(message)) {
    return new TrackerNotConnectedError();
  }
  if (message.startsWith("ClickUp 429")) return new TrackerRateLimitedError("Rate limited");
  if (tool === "create_webhook") {
    if (message.startsWith("The endpoint is not an allowed destination")) return new TrackerWebhookRefusedError("endpoint");
    if (message.startsWith("Only Workspace owners and admins")) return new TrackerWebhookRefusedError("role");
  }
  if (write && (message.includes("may or may not have been applied") || /^ClickUp 5\d\d/.test(message))) {
    return new TrackerWriteUncertainError("Write without a definite answer");
  }
  return new TrackerUnavailableError("Task tracker unavailable");
}

export function createClickUpTaskTracker(options: ClickUpTaskTrackerOptions): TaskTracker & TrackerWebhooks {
  const url = new URL("/mcp", options.serverUrl);

  async function call(
    telegramUserId: number,
    name: Tool,
    args: Record<string, unknown> = {},
    write = false,
  ): Promise<unknown> {
    const token = await options.accessToken(telegramUserId);
    const client = new Client({ name: "hack-bot", version: "1.0.0" });
    let sent = false;
    let status = 0;
    let result;
    try {
      await client.connect(
        new StreamableHTTPClientTransport(url, {
          fetch: async (input, init) => {
            const response = await options.fetch(new Request(input, init));
            status = response.status;
            return response;
          },
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      );
      sent = true;
      result = await client.callTool({ name, arguments: args }, { timeout: TIMEOUT_MS });
    } catch {
      // The cause may quote headers or links, so it is dropped on purpose.
      // A refused request never ran the tool.
      if (status === 401) throw new TrackerNotConnectedError();
      if (status === 429) throw new TrackerRateLimitedError("Rate limited");
      if (write && sent) throw new TrackerWriteUncertainError("Write without a definite answer");
      throw new TrackerUnavailableError("Task tracker unavailable");
    } finally {
      await client.close().catch(() => {});
    }

    const [content] = result.content;
    const text = content?.type === "text" ? content.text : "";
    if (result.isError) throw toDomainError(text, write, name);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      if (write) throw new TrackerWriteUncertainError("Unreadable write answer");
      throw new TrackerUnavailableError("Unreadable answer");
    }
  }

  return {
    async currentUser(telegramUserId) {
      const user = (await call(telegramUserId, "get_current_user")) as { id: number; username: string };
      return { id: user.id, username: user.username };
    },

    async listWorkspaces(telegramUserId) {
      const workspaces = (await call(telegramUserId, "list_workspaces")) as Array<{ id: string; name: string }>;
      return workspaces.map((w) => ({ id: String(w.id), name: w.name }));
    },

    async listTaskLists(telegramUserId, workspaceId) {
      const lists = (await call(telegramUserId, "list_lists", { workspaceId })) as Array<{
        id: string;
        name: string;
        space: string;
        folder?: string;
      }>;
      return lists.map((l) => ({ id: String(l.id), name: l.name, space: l.space, folder: l.folder ?? null }));
    },

    async listOpenTasks(telegramUserId, { workspaceId, assigneeId }) {
      const page = (await call(telegramUserId, "search_tasks", {
        workspaceId,
        assignees: [assigneeId],
        includeClosed: false,
        includeSubtasks: true,
      })) as {
        tasks: Array<{ name: string; status?: string; dueDate?: string | null; url: string }>;
        lastPage: boolean;
      };
      return {
        tasks: page.tasks.map((t) => ({
          name: t.name,
          status: t.status ?? null,
          dueDate: t.dueDate ? Number(t.dueDate) : null,
          url: t.url,
        })),
        hasMore: !page.lastPage,
      };
    },

    async createTask(telegramUserId, task) {
      const created = (await call(telegramUserId, "create_task", { ...task }, true)) as {
        name: string;
        url: string;
      };
      return { name: created.name, url: created.url };
    },

    async createWebhook(telegramUserId, webhook) {
      const created = (await call(
        telegramUserId,
        "create_webhook",
        { ...webhook, events: WEBHOOK_EVENTS },
        true,
      )) as { id: string; secret: string };
      return { id: created.id, secret: created.secret };
    },

    async deleteWebhook(telegramUserId, webhook) {
      await call(telegramUserId, "delete_webhook", { ...webhook }, true);
    },

    async getTask(telegramUserId, taskId) {
      const task = (await call(telegramUserId, "get_task", { taskId })) as {
        name: string;
        url: string;
        listId: string;
      };
      return { name: task.name, url: task.url, listId: String(task.listId) };
    },
  };
}
