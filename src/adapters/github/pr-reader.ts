// Read-only GitHub PR reader for on-demand PR triage (Phase 3).
// Uses the org GitHub App installation token (`pull_requests: read`, `checks: read`).

import { GithubUnavailableError } from "../../domain/errors";
import type { PrTriageFileChange, PrTriageMetadata } from "../../domain/entities";
import type { RepoFullName } from "../../domain/github";
import type { GithubPrReader } from "../../domain/ports";
import type { CiStatus } from "../../domain/triage/pre-filter";
import type { GithubAppAuth } from "./app-auth";

const DEFAULT_API_BASE = "https://api.github.com";
const USER_AGENT = "hack-bot";
const API_VERSION = "2022-11-28";
const REQUEST_TIMEOUT_MS = 10_000;

export interface GithubPrReaderOptions {
  auth: GithubAppAuth;
  fetch: typeof fetch;
  apiBaseUrl?: string;
}

const FAILING_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "action_required",
  "cancelled",
]);

function deriveCiStatus(checkRuns: unknown): CiStatus {
  if (!Array.isArray(checkRuns) || checkRuns.length === 0) return "unknown";
  let sawPending = false;
  let sawPassing = false;

  for (const raw of checkRuns) {
    if (raw === null || typeof raw !== "object") continue;
    const run = raw as { status?: unknown; conclusion?: unknown };
    if (run.status !== "completed") {
      sawPending = true;
      continue;
    }
    const conclusion = typeof run.conclusion === "string" ? run.conclusion : "";
    if (FAILING_CONCLUSIONS.has(conclusion)) {
      return "failing";
    }
    if (conclusion === "success" || conclusion === "neutral" || conclusion === "skipped") {
      sawPassing = true;
    }
  }

  if (sawPending) return "pending";
  if (sawPassing) return "passing";
  return "unknown";
}

export function createGithubPrReader(
  options: GithubPrReaderOptions,
): GithubPrReader {
  const apiBase = (options.apiBaseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, "");

  async function githubGet(token: string, path: string): Promise<unknown> {
    let response: Response;
    try {
      response = await options.fetch(`${apiBase}${path}`, {
        method: "GET",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": API_VERSION,
          "User-Agent": USER_AGENT,
        },
      });
    } catch {
      throw new GithubUnavailableError("GitHub PR request failed", "network");
    }

    if (response.status === 401) {
      throw new GithubUnavailableError("GitHub authentication failed", "auth-failed");
    }
    if (
      response.status === 429 ||
      (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0")
    ) {
      throw new GithubUnavailableError("GitHub API rate limited", "rate-limited");
    }
    if (!response.ok) {
      throw new GithubUnavailableError("GitHub API error", "http-error");
    }

    try {
      return await response.json();
    } catch {
      throw new GithubUnavailableError("Invalid GitHub response JSON", "bad-response");
    }
  }

  return {
    async getPullRequest(
      repo: RepoFullName,
      prNumber: number,
    ): Promise<PrTriageMetadata> {
      const token = await options.auth.getInstallationToken();
      const rawPr = (await githubGet(token, `/repos/${repo}/pulls/${prNumber}`)) as {
        title?: unknown;
        body?: unknown;
        html_url?: unknown;
        draft?: unknown;
        state?: unknown;
        additions?: unknown;
        deletions?: unknown;
        head?: { sha?: unknown };
      };

      const headSha = typeof rawPr?.head?.sha === "string" ? rawPr.head.sha : "";
      if (!headSha || typeof rawPr?.title !== "string" || typeof rawPr?.html_url !== "string") {
        throw new GithubUnavailableError("Malformed GitHub PR payload", "bad-response");
      }

      const [rawFiles, rawChecks] = await Promise.all([
        githubGet(token, `/repos/${repo}/pulls/${prNumber}/files?per_page=100`),
        githubGet(token, `/repos/${repo}/commits/${headSha}/check-runs?per_page=100`).catch(
          () => ({ check_runs: [] }),
        ),
      ]);

      const files: PrTriageFileChange[] = [];
      let sumFileLines = 0;
      if (Array.isArray(rawFiles)) {
        for (const f of rawFiles) {
          if (f === null || typeof f !== "object") continue;
          const item = f as {
            filename?: unknown;
            status?: unknown;
            additions?: unknown;
            deletions?: unknown;
            patch?: unknown;
          };
          if (typeof item.filename !== "string") continue;
          const additions = typeof item.additions === "number" ? item.additions : 0;
          const deletions = typeof item.deletions === "number" ? item.deletions : 0;
          sumFileLines += additions + deletions;
          files.push({
            filename: item.filename,
            status: typeof item.status === "string" ? item.status : "modified",
            additions,
            deletions,
            ...(typeof item.patch === "string" ? { patch: item.patch } : {}),
          });
        }
      }

      const prAdditions = typeof rawPr.additions === "number" ? rawPr.additions : 0;
      const prDeletions = typeof rawPr.deletions === "number" ? rawPr.deletions : 0;
      const totalChangedLines = Math.max(prAdditions + prDeletions, sumFileLines);

      const checkRuns =
        rawChecks !== null && typeof rawChecks === "object"
          ? (rawChecks as { check_runs?: unknown }).check_runs
          : [];

      return {
        repo,
        prNumber,
        title: rawPr.title,
        body: typeof rawPr.body === "string" ? rawPr.body : "",
        url: rawPr.html_url,
        headSha,
        isDraft: rawPr.draft === true,
        state: rawPr.state === "open" ? "open" : "closed",
        ciState: deriveCiStatus(checkRuns),
        totalChangedLines,
        files,
      };
    },
  };
}
