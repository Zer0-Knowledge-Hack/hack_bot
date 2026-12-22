// TaskTracker over the team's ClickUp MCP server (Streamable HTTP through a
// service binding). The server identifies the caller by `X-MCP-User`, so one
// client is created per user and request.

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  TrackerConfirmationError,
  TrackerNotConnectedError,
  TrackerRateLimitedError,
  TrackerUnavailableError,
  TrackerWriteUncertainError,
} from "../../domain/errors";
import type { TaskTracker } from "../../domain/ports";

// The host is never resolved: requests go through the binding.
const MCP_URL = "https://clickup-mcp/mcp";
const TIMEOUT_MS = 20_000;

export interface ClickUpBinding {
  fetch(request: Request): Promise<Response>;
}

export interface ClickUpTaskTrackerOptions {
  binding: ClickUpBinding;
  key: string;
}

// The server reports failures as tool error text; these are its documented
// prefixes (clickup-mcp docs/usage.md "Errors").
function toDomainError(message: string, write: boolean): Error {
  if (message.startsWith("ClickUp account not connected") || message.startsWith("ClickUp 401")) {
    return new TrackerNotConnectedError(/https:\/\/\S+/.exec(message)?.[0] ?? null);
  }
  if (message.startsWith("The stored ClickUp connection cannot be read")) {
    return new TrackerNotConnectedError();
  }
  if (message.startsWith("ClickUp 429")) return new TrackerRateLimitedError("Rate limited");
  if (message.startsWith("Wrong confirmation code") || message.startsWith("There is no pending connection")) {
    return new TrackerConfirmationError("Confirmation refused");
  }
  if (write && (message.includes("may or may not have been applied") || /^ClickUp 5\d\d/.test(message))) {
    return new TrackerWriteUncertainError("Write without a definite answer");
  }
  return new TrackerUnavailableError("Task tracker unavailable");
}

export function createClickUpTaskTracker(options: ClickUpTaskTrackerOptions): TaskTracker {
  async function call(
    telegramUserId: number,
    name: string,
    args: Record<string, unknown> = {},
    write = false,
  ): Promise<unknown> {
    const client = new Client({ name: "hack-bot", version: "1.0.0" });
    let sent = false;
    let result;
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(MCP_URL), {
          fetch: (input, init) => options.binding.fetch(new Request(input, init)),
          requestInit: {
            headers: {
              Authorization: `Bearer ${options.key}`,
              "X-MCP-User": `telegram:${telegramUserId}`,
            },
          },
        }),
      );
      sent = true;
      result = await client.callTool({ name, arguments: args }, { timeout: TIMEOUT_MS });
    } catch {
      // The cause may quote headers or links, so it is dropped on purpose.
      if (write && sent) throw new TrackerWriteUncertainError("Write without a definite answer");
      throw new TrackerUnavailableError("Task tracker unavailable");
    } finally {
      await client.close().catch(() => {});
    }

    const [content] = result.content;
    const text = content?.type === "text" ? content.text : "";
    if (result.isError) throw toDomainError(text, write);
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

    async confirmConnection(telegramUserId, code) {
      await call(telegramUserId, "confirm_clickup_connection", { code });
    },

    async disconnect(telegramUserId) {
      await call(telegramUserId, "disconnect_clickup");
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
  };
}
