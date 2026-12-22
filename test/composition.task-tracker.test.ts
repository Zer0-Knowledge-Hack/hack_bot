import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { buildTaskTracker } from "../src/composition";
import type { Env } from "../src/env";

const base = env as unknown as Env;
const configured = { CLICKUP_MCP_URL: "https://mcp.example", BOT_PUBLIC_URL: "https://bot.example" };

describe("buildTaskTracker", () => {
  it("is disabled unless both URLs are HTTPS URLs", () => {
    for (const name of ["CLICKUP_MCP_URL", "BOT_PUBLIC_URL"] as const) {
      for (const value of [undefined, " ", "not a url", "http://plain.example"]) {
        expect(buildTaskTracker({ ...base, ...configured, [name]: value })).toBeUndefined();
      }
    }
  });

  it("is disabled with the values shipped in wrangler.jsonc", () => {
    expect(buildTaskTracker(base)).toBeUndefined();
  });

  it("is enabled with both", () => {
    expect(buildTaskTracker({ ...base, ...configured })).toBeDefined();
  });
});
