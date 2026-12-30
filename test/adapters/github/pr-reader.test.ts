import { describe, expect, it, vi } from "vitest";
import { createGithubPrReader } from "../../../src/adapters/github/pr-reader";
import type { RepoFullName } from "../../../src/domain/github";

const repo = "acme/webapp" as RepoFullName;

function fakeAuth() {
  return {
    getInstallationToken: vi.fn(async () => "ghs_install_tok"),
    invalidate: vi.fn(),
  };
}

describe("createGithubPrReader", () => {
  it("paginates files, captures previous_filename, combines check-runs and legacy commit status", async () => {
    const page1Files = Array.from({ length: 100 }, (_, i) => ({
      filename: `src/file-${i}.ts`,
      status: "modified",
      additions: 1,
      deletions: 0,
      patch: "+1",
    }));
    const page2Files = [
      {
        filename: "src/public/util.ts",
        previous_filename: "contracts/Vault.sol",
        status: "renamed",
        additions: 2,
        deletions: 1,
        patch: "+2",
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/pulls/10")) {
        return new Response(
          JSON.stringify({
            title: "Big rename",
            body: "Moves file",
            html_url: "https://github.com/acme/webapp/pull/10",
            draft: false,
            state: "open",
            additions: 102,
            deletions: 1,
            changed_files: 101,
            head: { sha: "sha-10" },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/pulls/10/files?per_page=100&page=1")) {
        return new Response(JSON.stringify(page1Files), { status: 200 });
      }
      if (url.includes("/pulls/10/files?per_page=100&page=2")) {
        return new Response(JSON.stringify(page2Files), { status: 200 });
      }
      if (url.includes("/commits/sha-10/check-runs")) {
        return new Response(
          JSON.stringify({ total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] }),
          { status: 200 },
        );
      }
      if (url.includes("/commits/sha-10/status")) {
        return new Response(JSON.stringify({ total_count: 1, state: "failure" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const reader = createGithubPrReader({
      auth: fakeAuth(),
      fetch: fetchMock as unknown as typeof fetch,
    });
    const pr = await reader.getPullRequest(repo, 10);

    expect(pr.files).toHaveLength(101);
    expect(pr.filesTruncated).toBe(false);
    expect(pr.files[100]?.previousFilename).toBe("contracts/Vault.sol");
    // Legacy commit status failure overrides passing check-run
    expect(pr.ciState).toBe("failing");
  });

  it("sets ciState to 'error' when check-runs request fails and flags filesTruncated when changed_files exceeds fetched files", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/pulls/11")) {
        return new Response(
          JSON.stringify({
            title: "Huge PR",
            body: "",
            html_url: "https://github.com/acme/webapp/pull/11",
            draft: false,
            state: "open",
            additions: 10,
            deletions: 0,
            changed_files: 600,
            head: { sha: "sha-11" },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/pulls/11/files")) {
        return new Response(
          JSON.stringify([{ filename: "src/a.ts", status: "modified", additions: 10, deletions: 0 }]),
          { status: 200 },
        );
      }
      if (url.includes("/commits/sha-11/check-runs")) {
        return new Response("server error", { status: 500 });
      }
      return new Response("ok", { status: 200 });
    });

    const reader = createGithubPrReader({
      auth: fakeAuth(),
      fetch: fetchMock as unknown as typeof fetch,
    });
    const pr = await reader.getPullRequest(repo, 11);

    expect(pr.ciState).toBe("error");
    expect(pr.filesTruncated).toBe(true);
  });
});
