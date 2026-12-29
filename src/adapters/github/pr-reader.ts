// Read-only GitHub PR reader for on-demand PR triage (Phase 3).
// Uses the org GitHub App installation token (`pull_requests: read`, `checks: read`, `statuses: read`).
// Paginates files and check-runs (marking `filesTruncated` when incomplete),
// includes `previous_filename` on renames, combines check-runs + legacy commit
// statuses, and surfaces `ciState: "error"` whenever CI cannot be read.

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
const PER_PAGE = 100;
const MAX_FILE_PAGES = 5;
const MAX_CHECK_PAGES = 3;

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

function combineCiStatus(checkRuns: unknown[], legacyState: string | null): CiStatus {
  let sawPending = false;
  let sawPassing = false;

  if (legacyState === "failure" || legacyState === "error") {
    return "failing";
  }
  if (legacyState === "pending") {
    sawPending = true;
  } else if (legacyState === "success") {
    sawPassing = true;
  }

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

  async function fetchAllFiles(
    token: string,
    repo: RepoFullName,
    prNumber: number,
    expectedChangedFiles: number | null,
  ): Promise<{ files: PrTriageFileChange[]; sumFileLines: number; truncated: boolean }> {
    const files: PrTriageFileChange[] = [];
    let sumFileLines = 0;
    let truncated = false;

    for (let page = 1; page <= MAX_FILE_PAGES; page++) {
      const rawFiles = await githubGet(
        token,
        `/repos/${repo}/pulls/${prNumber}/files?per_page=${PER_PAGE}&page=${page}`,
      );
      if (!Array.isArray(rawFiles)) {
        throw new GithubUnavailableError("Malformed GitHub PR files payload", "bad-response");
      }

      for (const f of rawFiles) {
        if (f === null || typeof f !== "object") continue;
        const item = f as {
          filename?: unknown;
          previous_filename?: unknown;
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
          ...(typeof item.previous_filename === "string" && item.previous_filename
            ? { previousFilename: item.previous_filename }
            : {}),
          status: typeof item.status === "string" ? item.status : "modified",
          additions,
          deletions,
          ...(typeof item.patch === "string" ? { patch: item.patch } : {}),
        });
      }

      if (rawFiles.length < PER_PAGE) {
        break;
      }
      if (page === MAX_FILE_PAGES) {
        truncated = true;
      }
    }

    if (expectedChangedFiles !== null && files.length < expectedChangedFiles) {
      truncated = true;
    }

    return { files, sumFileLines, truncated };
  }

  async function fetchCiState(
    token: string,
    repo: RepoFullName,
    headSha: string,
  ): Promise<CiStatus> {
    try {
      const allRuns: unknown[] = [];
      for (let page = 1; page <= MAX_CHECK_PAGES; page++) {
        const rawChecks = await githubGet(
          token,
          `/repos/${repo}/commits/${headSha}/check-runs?per_page=${PER_PAGE}&page=${page}`,
        );
        const runs =
          rawChecks !== null &&
          typeof rawChecks === "object" &&
          Array.isArray((rawChecks as { check_runs?: unknown }).check_runs)
            ? (rawChecks as { check_runs: unknown[] }).check_runs
            : null;
        if (runs === null) {
          return "error";
        }
        allRuns.push(...runs);
        const totalCount =
          typeof (rawChecks as { total_count?: unknown }).total_count === "number"
            ? (rawChecks as { total_count: number }).total_count
            : allRuns.length;
        if (runs.length < PER_PAGE || allRuns.length >= totalCount) {
          break;
        }
        if (page === MAX_CHECK_PAGES && allRuns.length < totalCount) {
          // Unverified check runs remain -> fail closed.
          return "error";
        }
      }

      const rawStatus = await githubGet(token, `/repos/${repo}/commits/${headSha}/status`);
      const legacyState =
        rawStatus !== null && typeof rawStatus === "object"
          ? typeof (rawStatus as { state?: unknown }).state === "string"
            ? (rawStatus as { state: string }).state
            : null
          : null;
      const totalStatuses =
        rawStatus !== null &&
        typeof rawStatus === "object" &&
        typeof (rawStatus as { total_count?: unknown }).total_count === "number"
          ? (rawStatus as { total_count: number }).total_count
          : 0;

      return combineCiStatus(allRuns, totalStatuses > 0 ? legacyState : null);
    } catch {
      return "error";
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
        changed_files?: unknown;
        head?: { sha?: unknown };
      };

      const headSha = typeof rawPr?.head?.sha === "string" ? rawPr.head.sha : "";
      if (!headSha || typeof rawPr?.title !== "string" || typeof rawPr?.html_url !== "string") {
        throw new GithubUnavailableError("Malformed GitHub PR payload", "bad-response");
      }

      const expectedChangedFiles =
        typeof rawPr.changed_files === "number" ? rawPr.changed_files : null;

      const [fileResult, ciState] = await Promise.all([
        fetchAllFiles(token, repo, prNumber, expectedChangedFiles),
        fetchCiState(token, repo, headSha),
      ]);

      const prAdditions = typeof rawPr.additions === "number" ? rawPr.additions : 0;
      const prDeletions = typeof rawPr.deletions === "number" ? rawPr.deletions : 0;
      const totalChangedLines = Math.max(prAdditions + prDeletions, fileResult.sumFileLines);

      return {
        repo,
        prNumber,
        title: rawPr.title,
        body: typeof rawPr.body === "string" ? rawPr.body : "",
        url: rawPr.html_url,
        headSha,
        isDraft: rawPr.draft === true,
        state: rawPr.state === "open" ? "open" : "closed",
        ciState,
        totalChangedLines,
        filesTruncated: fileResult.truncated,
        files: fileResult.files,
      };
    },
  };
}
