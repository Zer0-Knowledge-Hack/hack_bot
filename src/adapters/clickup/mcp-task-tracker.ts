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
  type TrackerFailureReason,
} from "../../domain/errors";
import type { TaskTracker, TrackerWebhooks } from "../../domain/ports";

const TIMEOUT_MS = 20_000;

// The only events the bot can announce.
const WEBHOOK_EVENTS = ["taskCreated", "taskAssigneeUpdated", "taskStatusUpdated", "taskCommentPosted"];

type Tool =
  | "get_current_user"
  | "list_workspaces"
  | "list_lists"
  | "list_spaces"
  | "list_folders"
  | "search_tasks"
  | "create_task"
  | "create_webhook"
  | "list_webhooks"
  | "update_webhook"
  | "delete_webhook"
  | "get_task";

export interface ClickUpTaskTrackerOptions {
  serverUrl: string;
  accessToken(telegramUserId: number): Promise<string>;
  fetch(request: Request): Promise<Response>;
}

function toReason(message: string): TrackerFailureReason {
  const status = /^ClickUp (\d{3})\b/.exec(message)?.[1];
  if (status) return `clickup-${Number(status)}`;
  if (message.startsWith("Only Workspace owners and admins")) return "role";
  if (message.startsWith("The webhook was not found")) return "webhook-not-found";
  return "tool-error";
}

// The server reports failures as tool error text; these are its documented
// prefixes (clickup-mcp docs/usage.md "Errors" and its login).
function toDomainError(message: string, write: boolean, tool: Tool): Error {
  if (/^(ClickUp 401|The ClickUp login is gone|ClickUp no longer accepts this login)/.test(message)) {
    return new TrackerNotConnectedError();
  }
  if (message.startsWith("ClickUp 429")) return new TrackerRateLimitedError("Rate limited");
  const reason = toReason(message);
  if (tool === "create_webhook" || tool === "list_webhooks" || tool === "update_webhook") {
    if (message.startsWith("The endpoint is not an allowed destination")) return new TrackerWebhookRefusedError("endpoint");
    if (reason === "role") return new TrackerWebhookRefusedError("role");
  }
  if (write && (message.includes("may or may not have been applied") || /^ClickUp 5\d\d/.test(message))) {
    return new TrackerWriteUncertainError("Write without a definite answer", reason);
  }
  return new TrackerUnavailableError("Task tracker unavailable", reason);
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
            const request = new Request(input, init);
            // The client also tries an optional GET stream, which says nothing about the call.
            const isCall = request.method === "POST";
            if (isCall) status = 0;
            const response = await options.fetch(request);
            if (isCall) status = response.status;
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
      const reason: TrackerFailureReason = status >= 300 ? `mcp-${status}` : "no-answer";
      if (write && sent) throw new TrackerWriteUncertainError("Write without a definite answer", reason);
      throw new TrackerUnavailableError("Task tracker unavailable", reason);
    } finally {
      await client.close().catch(() => {});
    }

    const [content] = result.content;
    const text = content?.type === "text" ? content.text : "";
    if (result.isError) throw toDomainError(text, write, name);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      if (write) throw new TrackerWriteUncertainError("Unreadable write answer", "unreadable-answer");
      throw new TrackerUnavailableError("Unreadable answer", "unreadable-answer");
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

    async listSpaces(telegramUserId, workspaceId) {
      const spaces = (await call(telegramUserId, "list_spaces", { workspaceId })) as Array<{ id: string; name: string }>;
      return spaces.map((s) => ({ id: String(s.id), name: s.name }));
    },

    async listFolders(telegramUserId, spaceId) {
      const folders = (await call(telegramUserId, "list_folders", { spaceId })) as Array<{
        id: string;
        name: string;
        lists?: Array<{ id: string; name: string }>;
      }>;
      return folders.map((f) => ({
        id: String(f.id),
        name: f.name,
        lists: (f.lists ?? []).map((l) => ({ id: String(l.id), name: l.name })),
      }));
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

    async listWebhooks(telegramUserId, workspaceId) {
      const webhooks = (await call(telegramUserId, "list_webhooks", { workspaceId })) as Array<{
        id: string;
        status?: string;
      }>;
      return webhooks.map((w) => ({ id: String(w.id), status: w.status ?? null }));
    },

    async reactivateWebhook(telegramUserId, webhook) {
      await call(telegramUserId, "update_webhook", { ...webhook, reactivate: true }, true);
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
