import { describe, expect, it } from "vitest";
import { createGithubRestClient } from "../../../src/adapters/github/rest-client";
import { buildGithubPendingSource } from "../../../src/composition";
import type { RepoFullName } from "../../../src/domain/github";
import type { Env } from "../../../src/env";

const stubAuth = {
  getInstallationToken: async () => "ghs_mock_installation_token",
  invalidate: () => {},
};

describe("github rest-client", () => {
  it("lists open assigned issues and review-requested PRs scoped strictly to linked repos", async () => {
    const requestedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer ghs_mock_installation_token");

      if (url.includes("is%3Aissue")) {
        return new Response(
          JSON.stringify({
            items: [
              {
                number: 12,
                title: "Fix webhook retry",
                html_url: "https://github.com/myorg/app/issues/12",
                updated_at: "2026-05-01T08:00:00Z",
                repository_url: "https://api.github.com/repos/myorg/app",
              },
              {
                // Unlinked repo must be filtered out even if returned
                number: 99,
                title: "Secret unlinked issue",
                html_url: "https://github.com/otherorg/secret/issues/99",
                updated_at: "2026-05-01T08:00:00Z",
                repository_url: "https://api.github.com/repos/otherorg/secret",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          items: [
            {
              number: 45,
              title: "Add daily digest",
              html_url: "https://github.com/myorg/api/pull/45",
              updated_at: "2026-05-01T09:00:00Z",
              repository_url: "https://api.github.com/repos/myorg/api",
              pull_request: { url: "https://api.github.com/repos/myorg/api/pulls/45" },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const client = createGithubRestClient({ auth: stubAuth, fetch: mockFetch });
    const result = await client.listPendingForUser("@alice", [
      "myorg/app" as RepoFullName,
      "myorg/api" as RepoFullName,
    ]);

    expect(requestedUrls).toHaveLength(2);
    expect(requestedUrls[0]).toContain("assignee%3Aalice");
    expect(requestedUrls[0]).toContain("repo%3Amyorg%2Fapp");
    expect(requestedUrls[0]).toContain("repo%3Amyorg%2Fapi");
    expect(requestedUrls[1]).toContain("user-review-requested%3Aalice");

    expect(result).toEqual({
      assignedIssues: [
        {
          repo: "myorg/app",
          number: 12,
          title: "Fix webhook retry",
          url: "https://github.com/myorg/app/issues/12",
          updatedAt: "2026-05-01T08:00:00Z",
        },
      ],
      reviewRequests: [
        {
          repo: "myorg/api",
          number: 45,
          title: "Add daily digest",
          url: "https://github.com/myorg/api/pull/45",
          updatedAt: "2026-05-01T09:00:00Z",
        },
      ],
      hasMore: false,
    });
  });

  it("returns empty lists without calling fetch when repos is empty", async () => {
    let called = false;
    const client = createGithubRestClient({
      auth: stubAuth,
      fetch: async () => {
        called = true;
        return new Response("{}", { status: 200 });
      },
    });
    const res = await client.listPendingForUser("alice", []);
    expect(res).toEqual({ assignedIssues: [], reviewRequests: [], hasMore: false });
    expect(called).toBe(false);
  });

  it("invalidates token and retries once on 401, and retries once on 429 with retry-after", async () => {
    let tokenSeq = 0;
    let invalidated = 0;
    const auth = {
      getInstallationToken: async () => `ghs_tok_${tokenSeq}`,
      invalidate: () => {
        invalidated += 1;
        tokenSeq += 1;
      },
    };
    const sleeps: number[] = [];
    let calls = 0;
    const client = createGithubRestClient({
      auth,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetch: async () => {
        calls += 1;
        if (calls === 1) return new Response("expired", { status: 401 });
        if (calls === 2) {
          return new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "2" },
          });
        }
        return new Response(
          JSON.stringify({ total_count: 75, items: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const res = await client.listPendingForUser("alice", ["myorg/app" as RepoFullName]);
    expect(invalidated).toBeGreaterThanOrEqual(1);
    expect(sleeps).toEqual([2000]);
    expect(res.hasMore).toBe(true);
  });

  it("caps 401 retry to a single invalidate and throws auth-failed on persistent 401", async () => {
    let invalidated = 0;
    let issue401Calls = 0;
    const auth = {
      getInstallationToken: async () => `ghs_tok_${invalidated}`,
      invalidate: () => {
        invalidated += 1;
      },
    };
    const client = createGithubRestClient({
      auth,
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("is%3Apr")) {
          return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
        }
        issue401Calls += 1;
        return new Response("unauthorized", { status: 401 });
      },
    });

    await expect(
      client.listPendingForUser("alice", ["myorg/app" as RepoFullName]),
    ).rejects.toMatchObject({ name: "GithubUnavailableError", reason: "auth-failed" });
    expect(issue401Calls).toBe(2);
    expect(invalidated).toBe(1);
  });

  it("treats 403 with retry-after (secondary rate limit) as rate-limited and retries once", async () => {
    const sleeps: number[] = [];
    let issue403Calls = 0;
    const client = createGithubRestClient({
      auth: stubAuth,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("is%3Apr")) {
          return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200 });
        }
        issue403Calls += 1;
        return new Response("secondary rate limit", {
          status: 403,
          headers: { "x-ratelimit-remaining": "4999", "retry-after": "1" },
        });
      },
    });

    await expect(
      client.listPendingForUser("alice", ["myorg/app" as RepoFullName]),
    ).rejects.toMatchObject({ name: "GithubUnavailableError", reason: "rate-limited" });
    expect(sleeps).toEqual([1000]);
    expect(issue403Calls).toBe(2);
  });

  it("paginates batch repo fetches beyond 50 items and marks hasMore when page cap is reached", async () => {
    const makeIssues = (start: number, count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        number: start + idx,
        title: `Issue ${start + idx}`,
        html_url: `https://github.com/myorg/app/issues/${start + idx}`,
        updated_at: "2026-05-01T00:00:00Z",
        assignees: start + idx === 150 ? [{ login: "alice" }] : [],
      }));

    const client = createGithubRestClient({
      auth: stubAuth,
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/pulls?")) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("&page=1")) {
          return new Response(JSON.stringify(makeIssues(1, 100)), { status: 200 });
        }
        if (url.includes("&page=2")) {
          return new Response(JSON.stringify(makeIssues(101, 100)), { status: 200 });
        }
        return new Response(JSON.stringify(makeIssues(201, 100)), { status: 200 });
      },
    });

    const byUser = await client.listPendingForUsers!(["alice", "bob"], [
      "myorg/app" as RepoFullName,
    ]);
    expect(byUser.get("alice")?.assignedIssues.map((i) => i.number)).toEqual([150]);
    expect(byUser.get("alice")?.hasMore).toBe(true);
    expect(byUser.get("bob")?.assignedIssues).toEqual([]);
    expect(byUser.get("bob")?.hasMore).toBe(true);
  });

  it("batches team pending lookup via core REST endpoints (2 calls per repo)", async () => {
    const urls: string[] = [];
    const client = createGithubRestClient({
      auth: stubAuth,
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        urls.push(url);
        if (url.includes("/issues?")) {
          return new Response(
            JSON.stringify([
              {
                number: 10,
                title: "Assigned to Alice",
                html_url: "https://github.com/myorg/app/issues/10",
                updated_at: "2026-05-01T00:00:00Z",
                assignees: [{ login: "Alice" }],
              },
              {
                // PR returned by /issues must be ignored as an issue
                number: 20,
                title: "PR disguised as issue",
                html_url: "https://github.com/myorg/app/pull/20",
                pull_request: {},
                assignees: [{ login: "alice" }],
              },
            ]),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify([
            {
              number: 20,
              title: "Review needed from Bob",
              html_url: "https://github.com/myorg/app/pull/20",
              updated_at: "2026-05-01T00:00:00Z",
              requested_reviewers: [{ login: "bob" }],
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const byUser = await client.listPendingForUsers!(["alice", "bob"], [
      "myorg/app" as RepoFullName,
    ]);
    expect(urls).toHaveLength(2);
    expect(byUser.get("alice")?.assignedIssues.map((i) => i.number)).toEqual([10]);
    expect(byUser.get("alice")?.reviewRequests).toEqual([]);
    expect(byUser.get("bob")?.assignedIssues).toEqual([]);
    expect(byUser.get("bob")?.reviewRequests.map((p) => p.number)).toEqual([20]);
  });

  it("maps 403 rate-limit and 500 errors to GithubUnavailableError", async () => {
    const rateLimited = createGithubRestClient({
      auth: stubAuth,
      fetch: async () =>
        new Response("rate limited", {
          status: 403,
          headers: { "x-ratelimit-remaining": "0" },
        }),
    });
    await expect(
      rateLimited.listPendingForUser("alice", ["myorg/app" as RepoFullName]),
    ).rejects.toMatchObject({ name: "GithubUnavailableError", reason: "rate-limited" });

    const serverErr = createGithubRestClient({
      auth: stubAuth,
      fetch: async () => new Response("internal error", { status: 500 }),
    });
    await expect(
      serverErr.listPendingForUser("alice", ["myorg/app" as RepoFullName]),
    ).rejects.toMatchObject({ name: "GithubUnavailableError", reason: "http-error" });
  });

  it("buildGithubPendingSource fails gracefully (returns undefined) when env vars are missing", () => {
    expect(buildGithubPendingSource({} as Env)).toBeUndefined();
    expect(
      buildGithubPendingSource({
        GITHUB_APP_ID: "123",
        GITHUB_APP_INSTALLATION_ID: "456",
        GITHUB_APP_PRIVATE_KEY: "   ",
      } as Env),
    ).toBeUndefined();
  });
});

describe("github rest-client review state", () => {
  it("reads whether a review is still wanted", async () => {
    const urls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      urls.push(String(input));
      return Response.json({ state: "open", draft: false, requested_reviewers: [{ login: "Alice" }] });
    };
    const client = createGithubRestClient({ auth: stubAuth, fetch: mockFetch });

    const state = await client.getReviewState("myorg/app" as RepoFullName, 7);

    expect(state).toEqual({ open: true, draft: false, reviewers: ["alice"] });
    expect(urls).toEqual(["https://api.github.com/repos/myorg/app/pulls/7"]);
  });

  it("fails on a response that is not a pull request", async () => {
    const client = createGithubRestClient({ auth: stubAuth, fetch: async () => Response.json({}) });

    await expect(client.getReviewState("myorg/app" as RepoFullName, 7)).rejects.toThrow("Malformed");
  });
});
