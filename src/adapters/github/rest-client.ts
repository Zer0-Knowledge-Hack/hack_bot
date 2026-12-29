import { GithubUnavailableError } from "../../domain/errors";
import type { RepoFullName } from "../../domain/github";
import type {
  GithubPendingItem,
  GithubPendingItems,
  GithubPendingSource,
} from "../../domain/ports";
import type { GithubAppAuth } from "./app-auth";

// Read-only GitHub REST client for personal pending items (assigned open issues
// and open PRs requesting the user's review). Scoped strictly to linked repos.
// Required GitHub App permissions: `issues: read`, `pull_requests: read`,
// `checks: read`. Never logs tokens or raw payloads.

const DEFAULT_API_BASE = "https://api.github.com";
const USER_AGENT = "hack-bot";
const API_VERSION = "2022-11-28";
const REQUEST_TIMEOUT_MS = 10_000;
const REPOS_PER_QUERY = 8;
const PER_PAGE = 50;

export interface GithubRestClientOptions {
  auth: GithubAppAuth;
  fetch: typeof fetch;
  apiBaseUrl?: string;
}

interface SearchIssueRawItem {
  number?: unknown;
  title?: unknown;
  html_url?: unknown;
  updated_at?: unknown;
  repository_url?: unknown;
  pull_request?: unknown;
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

export function createGithubRestClient(
  options: GithubRestClientOptions,
): GithubPendingSource {
  const apiBase = (options.apiBaseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, "");

  async function runSearch(
    token: string,
    query: string,
    allowedRepos: ReadonlySet<string>,
    kind: "issue" | "pr",
  ): Promise<GithubPendingItem[]> {
    const url = `${apiBase}/search/issues?q=${encodeURIComponent(query)}&per_page=${PER_PAGE}&sort=updated&order=desc`;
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
      throw new GithubUnavailableError("GitHub search request failed", "network");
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

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new GithubUnavailableError("Invalid GitHub search response", "bad-response");
    }

    if (body === null || typeof body !== "object" || !("items" in body)) {
      throw new GithubUnavailableError("Malformed GitHub search response", "bad-response");
    }
    return parseSearchItems((body as { items: unknown }).items, allowedRepos, kind);
  }

  return {
    async listPendingForUser(
      githubLogin: string,
      repos: readonly RepoFullName[],
    ): Promise<GithubPendingItems> {
      const login = normalizeGithubLogin(githubLogin);
      if (!login || repos.length === 0) {
        return { assignedIssues: [], reviewRequests: [] };
      }

      const uniqueRepos = [...new Set(repos.map((r) => r.toLowerCase() as RepoFullName))];
      const allowedRepos = new Set<string>(uniqueRepos);
      const token = await options.auth.getInstallationToken();

      const assignedIssues: GithubPendingItem[] = [];
      const reviewRequests: GithubPendingItem[] = [];

      for (const batch of chunkRepos(uniqueRepos, REPOS_PER_QUERY)) {
        const repoQualifiers = batch.map((r) => `repo:${r}`).join(" ");
        const [issues, prs] = await Promise.all([
          runSearch(
            token,
            `is:issue is:open assignee:${login} ${repoQualifiers}`,
            allowedRepos,
            "issue",
          ),
          runSearch(
            token,
            `is:pr is:open review-requested:${login} ${repoQualifiers}`,
            allowedRepos,
            "pr",
          ),
        ]);
        assignedIssues.push(...issues);
        reviewRequests.push(...prs);
      }

      return {
        assignedIssues: dedupeByUrl(assignedIssues),
        reviewRequests: dedupeByUrl(reviewRequests),
      };
    },
  };
}
