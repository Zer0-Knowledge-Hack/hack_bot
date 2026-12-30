import { GITHUB_ALERT_HEADERS, githubCopy, reviewNotificationCopy } from "./copy";

// Domain-only GitHub event model. The adapter mapper (adapters/github) is
// the only place that reads raw webhook JSON — the domain never sees
// payload shapes (design.md "Architecture Decisions", Event filtering).

// Branded like TeamId/MemberId (see ids.ts) — always the lowercased
// `owner/repo` shape, never an unchecked string.
export type RepoFullName = string & { readonly __brand: "RepoFullName" };

// Owner and repo segments: at least one alphanumeric, dot, hyphen or
// underscore, no slashes or whitespace inside a segment.
const REPO_FULL_NAME_PATTERN = /^[a-z0-9._-]+\/[a-z0-9._-]+$/;

export function parseRepoFullName(raw: string): RepoFullName | null {
  const lower = raw.trim().toLowerCase();
  return REPO_FULL_NAME_PATTERN.test(lower) ? (lower as RepoFullName) : null;
}

// A github.com repo URL, with or without scheme or `www.`. Only the owner and
// repo segments are kept: a `.git` suffix, deeper paths (`/pull/17`), query
// and fragment are dropped.
const GITHUB_REPO_URL_PATTERN =
  /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/?#\s]+)\/([^/?#\s]+?)(?:\.git)?(?:[/?#].*)?$/i;

// User input from chat commands: either `owner/repo` or a pasted GitHub URL.
// Webhook payloads keep using the strict parseRepoFullName.
export function parseRepoReference(raw: string): RepoFullName | null {
  const trimmed = raw.trim();
  const url = GITHUB_REPO_URL_PATTERN.exec(trimmed);
  return parseRepoFullName(url ? `${url[1]}/${url[2]}` : trimmed);
}

export type GithubEventKind = "pull_request" | "issues" | "pull_request_review";
export type GithubEventAction =
  | "opened"
  | "closed"
  | "merged"
  | "review_requested"
  | "synchronize"
  | "reopened"
  | "converted_to_draft"
  | "ready_for_review"
  | "review_request_removed"
  | "submitted";

// Allowlisted fields only (design.md "Allowlisted Fields Only, No Payload
// Storage or Logging"). `reviewer` and `actor` are logins only.
export interface GithubEvent {
  org: string;
  repo: RepoFullName;
  kind: GithubEventKind;
  action: GithubEventAction;
  number: number;
  title: string;
  url: string;
  actor: string;
  reviewer?: string;
  reviewerIsTeam?: boolean;
  headSha?: string;
  draft?: boolean;
}

// Actions that post an alert to the linked forum topic. Noisy lifecycle
// transitions (synchronize, draft toggles, review_request_removed) are
// tracked for per-member DMs without spamming forum topics.
const TOPIC_ALERT_EVENTS: ReadonlySet<`${GithubEventKind}:${GithubEventAction}`> = new Set([
  "pull_request:opened",
  "pull_request:closed",
  "pull_request:merged",
  "pull_request:review_requested",
  "pull_request:reopened",
  "issues:opened",
  "issues:closed",
]);

export function shouldSendTopicAlert(event: GithubEvent): boolean {
  return TOPIC_ALERT_EVENTS.has(`${event.kind}:${event.action}`);
}

// Telegram's hard limit (design.md "Message"). Title is capped separately
// so one runaway field cannot silently swallow the rest of the message.
const TITLE_MAX = 256;
const MESSAGE_MAX = 4096;

export function formatGithubAlert(event: GithubEvent): string {
  const title = truncate(event.title, TITLE_MAX);
  const lines = [
    `${event.repo} — ${GITHUB_ALERT_HEADERS[`${event.kind}:${event.action}`]}`,
    `#${event.number}: ${title}`,
    event.reviewer !== undefined ? `${githubCopy.reviewerLabel} ${event.reviewer}` : null,
    `${githubCopy.byLabel} ${event.actor}`,
    event.url,
  ].filter((line): line is string => line !== null);
  return truncate(lines.join("\n"), MESSAGE_MAX);
}

export function formatReviewRequestedDm(params: {
  repo: RepoFullName;
  prNumber: number;
  title: string;
  url: string;
}): string {
  const title = truncate(params.title, TITLE_MAX);
  return truncate(
    reviewNotificationCopy.immediate(params.repo, params.prNumber, title, params.url),
    MESSAGE_MAX,
  );
}

export function formatStaleReviewReminderDm(params: {
  repo: RepoFullName;
  prNumber: number;
  title: string;
  url: string;
  hoursOpen: number;
}): string {
  const title = truncate(params.title, TITLE_MAX);
  return truncate(
    reviewNotificationCopy.staleReminder(
      params.repo,
      params.prNumber,
      title,
      params.url,
      params.hoursOpen,
    ),
    MESSAGE_MAX,
  );
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}
