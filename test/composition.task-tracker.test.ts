import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { buildTaskTracker } from "../src/composition";
import type { Env } from "../src/env";

const binding = { fetch: async () => new Response() };

describe("buildTaskTracker", () => {
  it("is disabled without the binding or the key", () => {
    const base = env as unknown as Env;
    expect(buildTaskTracker({ ...base, CLICKUP_MCP: undefined, CLICKUP_MCP_KEY: "k" })).toBeUndefined();
    expect(buildTaskTracker({ ...base, CLICKUP_MCP: binding, CLICKUP_MCP_KEY: " " })).toBeUndefined();
    expect(buildTaskTracker({ ...base, CLICKUP_MCP: binding, CLICKUP_MCP_KEY: undefined })).toBeUndefined();
  });

  it("is enabled with both", () => {
    const base = env as unknown as Env;
    expect(buildTaskTracker({ ...base, CLICKUP_MCP: binding, CLICKUP_MCP_KEY: "k" })).toBeDefined();
  });
});
