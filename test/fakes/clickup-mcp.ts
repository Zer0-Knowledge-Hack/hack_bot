// A fake ClickUp MCP service binding: speaks just enough Streamable HTTP
// (JSON responses, no sessions) for the official client.

export interface FakeToolCall {
  tool: string;
  args: Record<string, unknown>;
  user: string | null;
  authorization: string | null;
}

// A string answer is a tool error (`isError`); anything else is the JSON result.
export type FakeToolHandler = (call: FakeToolCall) => { error: string } | { result: unknown };

export interface FakeClickUpMcp {
  calls: FakeToolCall[];
  requests: Array<{ url: string; user: string | null; authorization: string | null }>;
  fetch(request: Request): Promise<Response>;
}

export function fakeClickUpMcp(
  handler: FakeToolHandler,
  options: { httpStatus?: number; dropToolCalls?: boolean } = {},
): FakeClickUpMcp {
  const calls: FakeToolCall[] = [];
  const requests: FakeClickUpMcp["requests"] = [];
  return {
    calls,
    requests,
    async fetch(request: Request): Promise<Response> {
      const user = request.headers.get("X-MCP-User");
      const authorization = request.headers.get("Authorization");
      requests.push({ url: request.url, user, authorization });
      if (options.httpStatus) return new Response("nope", { status: options.httpStatus });
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const message = (await request.json()) as {
        id?: number | string;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown>; protocolVersion?: string };
      };
      if (message.id === undefined) return new Response(null, { status: 202 });
      const answer = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
      if (message.method === "initialize") {
        return answer({
          protocolVersion: message.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "fake-clickup", version: "1.0.0" },
        });
      }
      if (message.method === "tools/call") {
        const call = {
          tool: message.params?.name ?? "",
          args: message.params?.arguments ?? {},
          user,
          authorization,
        };
        calls.push(call);
        if (options.dropToolCalls) throw new TypeError("network lost");
        const outcome = handler(call);
        return answer(
          "error" in outcome
            ? { isError: true, content: [{ type: "text", text: outcome.error }] }
            : { content: [{ type: "text", text: JSON.stringify(outcome.result) }] },
        );
      }
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: "Method not found" },
      });
    },
  };
}
