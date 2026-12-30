import { GithubUnavailableError } from "../../domain/errors";
import type { RepoFullName } from "../../domain/github";
import type {
  GithubPendingItem,
  GithubPendingItems,
  GithubPendingSource,
  GithubReviewStateSource,
  Sleep,
} from "../../domain/ports";
import type { GithubAppAuth } from "./app-auth";

// Read-only GitHub REST client for personal pending items (assigned open issues
// and open PRs requesting the user's review). Scoped strictly to linked repos.
// Required GitHub App permissions: `issues: read`, `pull_requests: read`.
// Never logs tokens or raw payloads.

const DEFAULT_API_BASE = "https://api.github.com";
const USER_AGENT = "hack-bot";
const API_VERSION = "2022-11-28";
const REQUEST_TIMEOUT_MS = 10_000;
const REPOS_PER_QUERY = 8;
const PER_PAGE = 50;
const BATCH_PER_PAGE = 100;
const MAX_BATCH_PAGES = 3;
// Bound any single retry-after sleep so a Worker request never stalls.
const MAX_RETRY_AFTER_MS = 5_000;

export interface GithubRestClientOptions {
  auth: GithubAppAuth;
  fetch: typeof fetch;
  apiBaseUrl?: string;
  sleep?: Sleep;
}

interface SearchIssueRawItem {
  number?: unknown;
  title?: unknown;
  html_url?: unknown;
  updated_at?: unknown;
  repository_url?: unknown;
  pull_request?: unknown;
}

interface RepoIssueRawItem {
  number?: unknown;
  title?: unknown;
  html_url?: unknown;
  updated_at?: unknown;
  pull_request?: unknown;
  assignees?: unknown;
}

interface RepoPullRawItem {
  number?: unknown;
  title?: unknown;
  html_url?: unknown;
  updated_at?: unknown;
  requested_reviewers?: unknown;
}

function repoFromRepositoryUrl(repositoryUrl: unknown): string | null {
  if (typeof repositoryUrl !== "string") return null;
  const match = /\/repos\/([^/]+\/[^/]+)\/?$/i.exec(repositoryUrl);
  return match?.[1] ? match[1].toLowerCase() : null;
}

function normalizeGithubLogin(raw: string): string {
  return raw.trim().replace(/^@+/, "");
}

function chunkRepos(repos: readonly RepoFullName[], size: number): RepoFullName[][] {
  const chunks: RepoFullName[][] = [];
  for (let i = 0; i < repos.length; i += size) {
    chunks.push(repos.slice(i, i + size));
  }
  return chunks;
}

function parseSearchItems(
  rawItems: unknown,
  allowedRepos: ReadonlySet<string>,
  kind: "issue" | "pr",
): GithubPendingItem[] {
  if (!Array.isArray(rawItems)) return [];
  const items: GithubPendingItem[] = [];
  for (const raw of rawItems) {
    if (raw === null || typeof raw !== "object") continue;
    const item = raw as SearchIssueRawItem;
    if (kind === "issue" && item.pull_request !== undefined) continue;
    const repo = repoFromRepositoryUrl(item.repository_url);
    if (!repo || !allowedRepos.has(repo)) continue;
    if (
      typeof item.number !== "number" ||
      typeof item.title !== "string" ||
      typeof item.html_url !== "string"
    ) {
      continue;
    }
    items.push({
      repo: repo as RepoFullName,
      number: item.number,
      title: item.title,
      url: item.html_url,
      updatedAt: typeof item.updated_at === "string" ? item.updated_at : "",
    });
  }
  return items;
}

function extractLogins(rawUsers: unknown): string[] {
  if (!Array.isArray(rawUsers)) return [];
  const out: string[] = [];
  for (const u of rawUsers) {
    if (u !== null && typeof u === "object" && typeof (u as { login?: unknown }).login === "string") {
      out.push((u as { login: string }).login.toLowerCase());
    }
  }
  return out;
}

function dedupeByUrl(items: GithubPendingItem[]): GithubPendingItem[] {
  const seen = new Set<string>();
  const out: GithubPendingItem[] = [];
  for (const item of items) {
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    out.push(item);
  }
  return out;
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }
  return null;
}

export function createGithubRestClient(
  options: GithubRestClientOptions,
): GithubPendingSource & GithubReviewStateSource {
  const apiBase = (options.apiBaseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const sleep: Sleep =
    options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  async function fetchGithubJson(url: string): Promise<unknown> {
    let authRetried = false;
    let rateLimitRetried = false;

    while (true) {
      const token = await options.auth.getInstallationToken();
      let response: Response;
      try {
        response = await options.fetch(url, {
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
        throw new GithubUnavailableError("GitHub request failed", "network");
      }

      if (response.status === 401) {
        if (!authRetried) {
          authRetried = true;
          options.auth.invalidate();
          continue;
        }
        throw new GithubUnavailableError("GitHub authentication failed", "auth-failed");
      }

      const isRateLimited =
        response.status === 429 ||
        (response.status === 403 &&
          (response.headers.get("x-ratelimit-remaining") === "0" ||
            response.headers.get("retry-after") !== null));
      if (isRateLimited) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        if (!rateLimitRetried && retryAfterMs !== null) {
          rateLimitRetried = true;
          await sleep(retryAfterMs);
          continue;
        }
        throw new GithubUnavailableError("GitHub API rate limited", "rate-limited");
      }

      if (!response.ok) {
        throw new GithubUnavailableError("GitHub API error", "http-error");
      }

      try {
        return await response.json();
      } catch {
        throw new GithubUnavailableError("Invalid GitHub response", "bad-response");
      }
    }
  }

  async function runSearch(
    query: string,
    allowedRepos: ReadonlySet<string>,
    kind: "issue" | "pr",
  ): Promise<{ items: GithubPendingItem[]; hasMore: boolean }> {
    const url = `${apiBase}/search/issues?q=${encodeURIComponent(query)}&per_page=${PER_PAGE}&sort=updated&order=desc`;
    const body = await fetchGithubJson(url);

    if (body === null || typeof body !== "object" || !("items" in body)) {
      throw new GithubUnavailableError("Malformed GitHub search response", "bad-response");
    }
    const record = body as Record<string, unknown>;
    const rawItems = record.items;
    const totalCount =
      typeof record.total_count === "number" ? record.total_count : 0;
    const returnedCount = Array.isArray(rawItems) ? rawItems.length : 0;
    return {
      items: parseSearchItems(rawItems, allowedRepos, kind),
      hasMore: totalCount > returnedCount,
    };
  }

  return {
    async getReviewState(repo: RepoFullName, prNumber: number) {
      const body = await fetchGithubJson(`${apiBase}/repos/${repo}/pulls/${prNumber}`);
      const pull = body as { state?: unknown; draft?: unknown; requested_reviewers?: unknown } | null;
      if (typeof pull?.state !== "string" || !Array.isArray(pull.requested_reviewers)) {
        throw new GithubUnavailableError("Malformed GitHub pull response", "bad-response");
      }
      return {
        open: pull.state === "open",
        draft: pull.draft === true,
        reviewers: extractLogins(pull.requested_reviewers),
      };
    },

    async listPendingForUser(
      githubLogin: string,
      repos: readonly RepoFullName[],
    ): Promise<GithubPendingItems> {
      const login = normalizeGithubLogin(githubLogin);
      if (!login || repos.length === 0) {
        return { assignedIssues: [], reviewRequests: [], hasMore: false };
      }

      const uniqueRepos = [...new Set(repos.map((r) => r.toLowerCase() as RepoFullName))];
      const allowedRepos = new Set<string>(uniqueRepos);

      const assignedIssues: GithubPendingItem[] = [];
      const reviewRequests: GithubPendingItem[] = [];
      let hasMore = false;

      for (const batch of chunkRepos(uniqueRepos, REPOS_PER_QUERY)) {
        const repoQualifiers = batch.map((r) => `repo:${r}`).join(" ");
        const [issuesRes, prsRes] = await Promise.all([
          runSearch(
            `is:issue is:open assignee:${login} ${repoQualifiers}`,
            allowedRepos,
            "issue",
          ),
          runSearch(
            `is:pr is:open user-review-requested:${login} ${repoQualifiers}`,
            allowedRepos,
            "pr",
          ),
        ]);
        assignedIssues.push(...issuesRes.items);
        reviewRequests.push(...prsRes.items);
        if (issuesRes.hasMore || prsRes.hasMore) hasMore = true;
      }

      return {
        assignedIssues: dedupeByUrl(assignedIssues),
        reviewRequests: dedupeByUrl(reviewRequests),
        hasMore,
      };
    },

    // Team-level batch fetch using core REST endpoints (5,000 req/hr limit
    // instead of Search API's 30 req/min limit): paginates up to MAX_BATCH_PAGES
    // pages of 100 items per repo. If still truncated, marks `hasMore: true` so
    // callers can fall back to per-user search when needed.
    async listPendingForUsers(
      githubLogins: readonly string[],
      repos: readonly RepoFullName[],
    ): Promise<Map<string, GithubPendingItems>> {
      const results = new Map<string, GithubPendingItems>();
      const wanted = new Set<string>();
      for (const raw of githubLogins) {
        const login = normalizeGithubLogin(raw).toLowerCase();
        if (login) {
          wanted.add(login);
          results.set(login, { assignedIssues: [], reviewRequests: [], hasMore: false });
        }
      }
      if (wanted.size === 0 || repos.length === 0) {
        return results;
      }

      const uniqueRepos = [...new Set(repos.map((r) => r.toLowerCase() as RepoFullName))];

      async function fetchPaginated(endpoint: string): Promise<{
        items: unknown[];
        truncated: boolean;
      }> {
        const all: unknown[] = [];
        for (let page = 1; page <= MAX_BATCH_PAGES; page++) {
          const body = await fetchGithubJson(
            `${endpoint}&per_page=${BATCH_PER_PAGE}&page=${page}`,
          );
          if (!Array.isArray(body)) {
            throw new GithubUnavailableError("Malformed GitHub repo response", "bad-response");
          }
          all.push(...body);
          if (body.length < BATCH_PER_PAGE) {
            return { items: all, truncated: false };
          }
        }
        return { items: all, truncated: true };
      }

      for (const repo of uniqueRepos) {
        const [issuesPage, pullsPage] = await Promise.all([
          fetchPaginated(
            `${apiBase}/repos/${repo}/issues?state=open&sort=updated&direction=desc`,
          ),
          fetchPaginated(
            `${apiBase}/repos/${repo}/pulls?state=open&sort=updated&direction=desc`,
          ),
        ]);

        if (issuesPage.truncated || pullsPage.truncated) {
          for (const entry of results.values()) entry.hasMore = true;
        }

        for (const raw of issuesPage.items) {
          if (raw === null || typeof raw !== "object") continue;
          const item = raw as RepoIssueRawItem;
          if (item.pull_request !== undefined) continue;
          if (
            typeof item.number !== "number" ||
            typeof item.title !== "string" ||
            typeof item.html_url !== "string"
          ) {
            continue;
          }
          const pendingItem: GithubPendingItem = {
            repo,
            number: item.number,
            title: item.title,
            url: item.html_url,
            updatedAt: typeof item.updated_at === "string" ? item.updated_at : "",
          };
          for (const login of extractLogins(item.assignees)) {
            const bucket = results.get(login);
            if (bucket) bucket.assignedIssues.push(pendingItem);
          }
        }

        for (const raw of pullsPage.items) {
          if (raw === null || typeof raw !== "object") continue;
          const item = raw as RepoPullRawItem;
          if (
            typeof item.number !== "number" ||
            typeof item.title !== "string" ||
            typeof item.html_url !== "string"
          ) {
            continue;
          }
          const pendingItem: GithubPendingItem = {
            repo,
            number: item.number,
            title: item.title,
            url: item.html_url,
            updatedAt: typeof item.updated_at === "string" ? item.updated_at : "",
          };
          for (const login of extractLogins(item.requested_reviewers)) {
            const bucket = results.get(login);
            if (bucket) bucket.reviewRequests.push(pendingItem);
          }
        }
      }

      for (const [login, bucket] of results) {
        results.set(login, {
          assignedIssues: dedupeByUrl(bucket.assignedIssues),
          reviewRequests: dedupeByUrl(bucket.reviewRequests),
          hasMore: bucket.hasMore,
        });
      }

      return results;
    },
  };
}
