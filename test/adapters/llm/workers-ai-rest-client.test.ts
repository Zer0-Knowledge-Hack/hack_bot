import { describe, expect, it, vi } from "vitest";
import { createWorkersAiRestClient } from "../../../src/adapters/llm/workers-ai-rest-client";
import {
  UserAiQuotaExceededError,
  UserAiUnavailableError,
} from "../../../src/domain/errors";

describe("createWorkersAiRestClient", () => {
  const creds = {
    accountId: "0123456789abcdef0123456789abcdef",
    apiToken: "cf-user-token-xyz",
  };

  it("calls per-user Cloudflare REST endpoint with enable_thinking:false for GLM-4.7-Flash", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(
        JSON.stringify({
          success: true,
          result: {
            choices: [{ message: { content: '{"verdict":"approve","summary":"Clean","draftedComment":"LGTM"}' } }],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const client = createWorkersAiRestClient({ fetch: fetchMock as unknown as typeof fetch });
    const text = await client.runChat(
      creds,
      "@cf/zai-org/glm-4.7-flash",
      [{ role: "user", content: "hi" }],
      AbortSignal.timeout(5_000),
    );

    expect(text).toContain('"approve"');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${creds.accountId}/ai/run/@cf/zai-org/glm-4.7-flash`,
    );
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${creds.apiToken}`);
    const body = JSON.parse(String(init?.body));
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  it("omits chat_template_kwargs for Qwen fallback model", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(
        JSON.stringify({
          success: true,
          result: { response: '{"verdict":"approve","summary":"ok","draftedComment":"ok"}' },
        }),
        { status: 200 },
      ),
    );
    const client = createWorkersAiRestClient({ fetch: fetchMock as unknown as typeof fetch });
    await client.runChat(
      creds,
      "@cf/qwen/qwen3-30b-a3b-fp8",
      [{ role: "user", content: "hi" }],
      AbortSignal.timeout(5_000),
    );
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    expect(body.chat_template_kwargs).toBeUndefined();
  });

  it("throws UserAiQuotaExceededError on HTTP 429 or error code 3036", async () => {
    const fetch429 = vi.fn(async () => new Response("rate limited", { status: 429 }));
    const client429 = createWorkersAiRestClient({ fetch: fetch429 as unknown as typeof fetch });
    await expect(
      client429.runChat(creds, "@cf/zai-org/glm-4.7-flash", [{ role: "user", content: "x" }], AbortSignal.timeout(5_000)),
    ).rejects.toThrow(UserAiQuotaExceededError);

    const fetch3036 = vi.fn(async () =>
      new Response(
        JSON.stringify({ success: false, errors: [{ code: 3036, message: "daily free allocation reached" }] }),
        { status: 400 },
      ),
    );
    const client3036 = createWorkersAiRestClient({ fetch: fetch3036 as unknown as typeof fetch });
    await expect(
      client3036.runChat(creds, "@cf/zai-org/glm-4.7-flash", [{ role: "user", content: "x" }], AbortSignal.timeout(5_000)),
    ).rejects.toThrow(UserAiQuotaExceededError);
  });

  it("throws UserAiUnavailableError (not quota) on transient 3040 capacity error even with HTTP 429 so fallback model can run", async () => {
    const fetch3040 = vi.fn(async () =>
      new Response(
        JSON.stringify({ success: false, errors: [{ code: 3040, message: "Capacity temporarily exceeded" }] }),
        { status: 429 },
      ),
    );
    const client = createWorkersAiRestClient({ fetch: fetch3040 as unknown as typeof fetch });
    await expect(
      client.runChat(creds, "@cf/zai-org/glm-4.7-flash", [{ role: "user", content: "x" }], AbortSignal.timeout(5_000)),
    ).rejects.toMatchObject({ name: UserAiUnavailableError.name, reason: "http-error" });
  });

  it("throws UserAiUnavailableError(auth-failed) on 401/403", async () => {
    const fetch401 = vi.fn(async () => new Response("unauthorized", { status: 401 }));
    const client = createWorkersAiRestClient({ fetch: fetch401 as unknown as typeof fetch });
    await expect(
      client.runChat(creds, "@cf/zai-org/glm-4.7-flash", [{ role: "user", content: "x" }], AbortSignal.timeout(5_000)),
    ).rejects.toMatchObject({ name: UserAiUnavailableError.name, reason: "auth-failed" });
  });
});
