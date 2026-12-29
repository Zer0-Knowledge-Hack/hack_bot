import {
  GithubUnavailableError,
  TrackerNotConnectedError,
  TrackerRateLimitedError,
  TrackerUnavailableError,
} from "../errors";
import type { RepoFullName } from "../github";
import type { TeamId } from "../ids";
import type {
  GithubOrgClaimRepo,
  GithubPendingItem,
  GithubPendingSource,
  Logger,
  MemberRepo,
  MembershipRepo,
  ProfileRepo,
  RepoTopicLinkRepo,
  TaskTracker,
  TrackerSettingsRepo,
} from "../ports";
import { listMyTasks, type MyTasksResult } from "./list-my-tasks";

// GitHub username format: 1-39 chars, alphanumeric or single hyphens,
// cannot start/end with hyphen (prevents search qualifier injection).
const GITHUB_LOGIN_RE = /^(?=.{1,39}$)[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;

export function parseGithubLogin(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^@+/, "");
  if (!cleaned || !GITHUB_LOGIN_RE.test(cleaned)) return null;
  return cleaned;
}

export interface ListMyPendingDeps {
  memberRepo: MemberRepo;
  membershipRepo: MembershipRepo;
  profileRepo: ProfileRepo;
  repoTopicLinkRepo: RepoTopicLinkRepo;
  githubOrgClaimRepo: GithubOrgClaimRepo;
  taskTracker?: TaskTracker;
  trackerSettingsRepo?: TrackerSettingsRepo;
  githubPendingSource?: GithubPendingSource;
  logger?: Logger;
}

export type ClickUpPendingSection =
  | { kind: "not-configured" }
  | { kind: "not-connected" }
  | { kind: "rate-limited" }
  | { kind: "unavailable" }
  | { kind: "ok"; result: MyTasksResult };

export type GithubPendingSection =
  | { kind: "not-configured" }
  | { kind: "no-github-username" }
  | { kind: "no-linked-repos" }
  | { kind: "unavailable" }
  | {
      kind: "ok";
      assignedIssues: GithubPendingItem[];
      reviewRequests: GithubPendingItem[];
      hasMore?: boolean;
    };

export interface MyPendingResult {
  clickUp: ClickUpPendingSection;
  github: GithubPendingSection;
}

// Resolves the team's linked repositories whose org claim is still active.
export async function listClaimedLinkedRepos(
  teamId: TeamId,
  deps: Pick<ListMyPendingDeps, "repoTopicLinkRepo" | "githubOrgClaimRepo">,
): Promise<RepoFullName[]> {
  const links = await deps.repoTopicLinkRepo.list(teamId);
  const claimedRepos: RepoFullName[] = [];
  for (const link of links) {
    const claimed = await deps.githubOrgClaimRepo.isClaimedBy(teamId, link.orgLogin);
    if (claimed) claimedRepos.push(link.repoFullName);
  }
  return claimedRepos;
}

async function fetchClickUpSection(
  input: { teamId: TeamId; telegramUserId: number },
  deps: ListMyPendingDeps,
): Promise<ClickUpPendingSection> {
  if (!deps.taskTracker || !deps.trackerSettingsRepo) {
    return { kind: "not-configured" };
  }
  try {
    const result = await listMyTasks(input, {
      taskTracker: deps.taskTracker,
      trackerSettingsRepo: deps.trackerSettingsRepo,
    });
    return { kind: "ok", result };
  } catch (err) {
    if (err instanceof TrackerNotConnectedError) {
      return { kind: "not-connected" };
    }
    if (err instanceof TrackerRateLimitedError) {
      return { kind: "rate-limited" };
    }
    if (err instanceof TrackerUnavailableError) {
      deps.logger?.log({
        event: "list-my-pending-clickup",
        teamId: input.teamId,
        outcome: "error",
        errorCode: err.name,
        ...(err.reason ? { reason: err.reason } : {}),
      });
      return { kind: "unavailable" };
    }
    throw err;
  }
}

async function fetchGithubSection(
  input: { teamId: TeamId; telegramUserId: number },
  deps: ListMyPendingDeps,
): Promise<GithubPendingSection> {
  if (!deps.githubPendingSource) {
    return { kind: "not-configured" };
  }

  const member = await deps.memberRepo.findByTelegramUserId(input.telegramUserId);
  const membership = member
    ? await deps.membershipRepo.getByMember(input.teamId, member.id)
    : null;
  if (!membership) {
    return { kind: "no-github-username" };
  }

  const [fields, repos] = await Promise.all([
    deps.profileRepo.list(input.teamId, membership.id),
    listClaimedLinkedRepos(input.teamId, deps),
  ]);

  const githubField = fields.find((f) => f.field === "github_username" && !f.unreadable);
  const githubLogin = parseGithubLogin(githubField?.value);
  if (!githubLogin) {
    return { kind: "no-github-username" };
  }

  if (repos.length === 0) {
    return { kind: "no-linked-repos" };
  }

  try {
    const items = await deps.githubPendingSource.listPendingForUser(githubLogin, repos);
    return {
      kind: "ok",
      assignedIssues: items.assignedIssues,
      reviewRequests: items.reviewRequests,
      ...(items.hasMore ? { hasMore: true } : {}),
    };
  } catch (err) {
    if (err instanceof GithubUnavailableError) {
      deps.logger?.log({
        event: "list-my-pending-github",
        teamId: input.teamId,
        outcome: "error",
        errorCode: err.name,
        reason: err.reason,
      });
      return { kind: "unavailable" };
    }
    throw err;
  }
}

// Merges personal open ClickUp tasks + GitHub assigned issues + GitHub pending
// review requests for the caller, degrading gracefully when either source is
// unconfigured or temporarily unavailable.
export async function listMyPending(
  input: { teamId: TeamId; telegramUserId: number },
  deps: ListMyPendingDeps,
): Promise<MyPendingResult> {
  const [clickUp, github] = await Promise.all([
    fetchClickUpSection(input, deps),
    fetchGithubSection(input, deps),
  ]);
  return { clickUp, github };
}

export function hasPendingItems(result: MyPendingResult): boolean {
  const hasClickUp =
    result.clickUp.kind === "ok" &&
    result.clickUp.result.kind === "tasks" &&
    result.clickUp.result.tasks.length > 0;
  const hasGithub =
    result.github.kind === "ok" &&
    (result.github.assignedIssues.length > 0 || result.github.reviewRequests.length > 0);
  return hasClickUp || hasGithub;
}

export function hasSourceFailure(result: MyPendingResult): boolean {
  return (
    result.clickUp.kind === "unavailable" ||
    result.clickUp.kind === "rate-limited" ||
    result.github.kind === "unavailable"
  );
}
