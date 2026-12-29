import { describe, expect, it } from "vitest";
import { createGithubRestClient } from "../../../src/adapters/github/rest-client";
import { buildGithubPendingSource } from "../../../src/composition";
import type { RepoFullName } from "../../../src/domain/github";
import type { Env } from "../../../src/env";

const stubAuth = {
  getInstallationToken: async () => "ghs_mock_installation_token",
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
    expect(requestedUrls[1]).toContain("review-requested%3Aalice");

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
    expect(res).toEqual({ assignedIssues: [], reviewRequests: [] });
    expect(called).toBe(false);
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
