import {
  GithubUnavailableError,
  TrackerNotConnectedError,
  TrackerRateLimitedError,
  TrackerUnavailableError,
} from "../errors";
import type { TeamId } from "../ids";
import type {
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

export interface ListMyPendingDeps {
  memberRepo: MemberRepo;
  membershipRepo: MembershipRepo;
  profileRepo: ProfileRepo;
  repoTopicLinkRepo: RepoTopicLinkRepo;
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
    };

export interface MyPendingResult {
  clickUp: ClickUpPendingSection;
  github: GithubPendingSection;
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

  const [fields, links] = await Promise.all([
    deps.profileRepo.list(input.teamId, membership.id),
    deps.repoTopicLinkRepo.list(input.teamId),
  ]);

  const githubField = fields.find((f) => f.field === "github_username" && !f.unreadable);
  const githubLogin = githubField?.value.trim().replace(/^@+/, "") ?? "";
  if (!githubLogin) {
    return { kind: "no-github-username" };
  }

  if (links.length === 0) {
    return { kind: "no-linked-repos" };
  }

  const repos = links.map((l) => l.repoFullName);
  try {
    const items = await deps.githubPendingSource.listPendingForUser(githubLogin, repos);
    return {
      kind: "ok",
      assignedIssues: items.assignedIssues,
      reviewRequests: items.reviewRequests,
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
