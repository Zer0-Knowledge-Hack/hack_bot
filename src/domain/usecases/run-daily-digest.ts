import { GithubUnavailableError, PublishFailedError } from "../errors";
import type { TeamId } from "../ids";
import type {
  ChatPublisher,
  DigestSettingsRepo,
  GithubPendingItems,
  GithubPendingSource,
  Logger,
  TeamMemberRecipient,
} from "../ports";
import {
  hasPendingItems,
  hasSourceFailure,
  listClaimedLinkedRepos,
  listMyPending,
  parseGithubLogin,
  type ListMyPendingDeps,
  type MyPendingResult,
} from "./list-my-pending";

export interface RunDailyDigestDeps extends ListMyPendingDeps {
  digestSettingsRepo: DigestSettingsRepo;
  chatPublisher: ChatPublisher;
  logger: Logger;
  formatDigest: (result: MyPendingResult) => string;
}

export interface DailyDigestSummary {
  teamsChecked: number;
  sent: number;
  skippedOptOut: number;
  skippedEmpty: number;
  skippedAlreadySent: number;
  failed: number;
}

// When the GitHub adapter supports team-level batch fetching, prefetch once per
// team across claimed linked repos (2-6 paginated core REST calls per repo,
// falling back to per-user search only if a user has 0 matches in a truncated
// batch window) to stay well within GitHub's rate limits.
async function buildTeamGithubSource(
  teamId: TeamId,
  eligibleRecipients: readonly TeamMemberRecipient[],
  deps: RunDailyDigestDeps,
): Promise<GithubPendingSource | undefined> {
  const source = deps.githubPendingSource;
  if (!source) return undefined;
  if (!source.listPendingForUsers || eligibleRecipients.length === 0) {
    return source;
  }

  const [repos, allFields] = await Promise.all([
    listClaimedLinkedRepos(teamId, deps),
    deps.profileRepo.list(teamId),
  ]);
  if (repos.length === 0) return source;

  const eligibleMembershipIds = new Set(eligibleRecipients.map((r) => r.membershipId));
  const logins: string[] = [];
  for (const field of allFields) {
    if (
      field.field === "github_username" &&
      !field.unreadable &&
      eligibleMembershipIds.has(field.membershipId)
    ) {
      const login = parseGithubLogin(field.value);
      if (login) logins.push(login);
    }
  }
  if (logins.length === 0) return source;

  let prefetched: Map<string, GithubPendingItems>;
  try {
    prefetched = await source.listPendingForUsers(logins, repos);
  } catch (err) {
    if (err instanceof GithubUnavailableError) {
      return {
        async listPendingForUser() {
          throw err;
        },
      };
    }
    throw err;
  }

  return {
    async listPendingForUser(githubLogin, userRepos) {
      const entry = prefetched.get(githubLogin.toLowerCase());
      if (!entry) {
        return { assignedIssues: [], reviewRequests: [] };
      }
      // If the team batch hit its page cap and this user had no matches in the
      // prefetched window, fall back to a targeted per-user search so their
      // assignments/reviews beyond the batch window are never silently dropped.
      if (
        entry.hasMore &&
        entry.assignedIssues.length === 0 &&
        entry.reviewRequests.length === 0
      ) {
        return source.listPendingForUser(githubLogin, userRepos);
      }
      return entry;
    },
  };
}

// Runs once per scheduled UTC hour. Finds teams configured for that UTC hour,
// skips opted-out members and members with no pending items, enforces once-per-
// UTC-day idempotency, and sends a personal DM digest to each eligible member.
export async function runDailyDigest(
  input: { nowMs: number },
  deps: RunDailyDigestDeps,
): Promise<DailyDigestSummary> {
  const nowDate = new Date(input.nowMs);
  const hourUtc = nowDate.getUTCHours();
  const utcDay = nowDate.toISOString().slice(0, 10);

  const summary: DailyDigestSummary = {
    teamsChecked: 0,
    sent: 0,
    skippedOptOut: 0,
    skippedEmpty: 0,
    skippedAlreadySent: 0,
    failed: 0,
  };

  const teams = await deps.digestSettingsRepo.listEnabledTeamsForHour(hourUtc);
  summary.teamsChecked = teams.length;

  for (const team of teams) {
    let recipients: TeamMemberRecipient[];
    let optedOutIds: Set<number>;
    let teamGithubSource: GithubPendingSource | undefined;
    try {
      [recipients, optedOutIds] = await Promise.all([
        deps.digestSettingsRepo.listTeamRecipients(team.teamId),
        deps.digestSettingsRepo.listOptedOutUserIds(team.teamId),
      ]);
      const eligible = recipients.filter((r) => !optedOutIds.has(r.telegramUserId));
      teamGithubSource = await buildTeamGithubSource(team.teamId, eligible, deps);
    } catch (err) {
      summary.failed += 1;
      deps.logger.log({
        event: "daily-digest-team",
        teamId: team.teamId,
        outcome: "error",
        errorCode: err instanceof Error ? err.name : "UnknownError",
      });
      continue;
    }

    const teamDeps: ListMyPendingDeps = {
      ...deps,
      githubPendingSource: teamGithubSource,
    };

    for (const recipient of recipients) {
      if (optedOutIds.has(recipient.telegramUserId)) {
        summary.skippedOptOut += 1;
        continue;
      }

      let pending: MyPendingResult;
      try {
        pending = await listMyPending(
          { teamId: team.teamId, telegramUserId: recipient.telegramUserId },
          teamDeps,
        );
      } catch (err) {
        summary.failed += 1;
        deps.logger.log({
          event: "daily-digest-fetch",
          teamId: team.teamId,
          membershipId: recipient.membershipId,
          outcome: "error",
          errorCode: err instanceof Error ? err.name : "UnknownError",
        });
        continue;
      }

      if (!hasPendingItems(pending)) {
        const truncatedEmpty = pending.github.kind === "ok" && pending.github.hasMore === true;
        if (hasSourceFailure(pending) || truncatedEmpty) {
          summary.failed += 1;
        } else {
          summary.skippedEmpty += 1;
        }
        continue;
      }

      let claimed: boolean;
      try {
        claimed = await deps.digestSettingsRepo.claimDailyDelivery(
          team.teamId,
          recipient.telegramUserId,
          utcDay,
          input.nowMs,
        );
      } catch (err) {
        summary.failed += 1;
        deps.logger.log({
          event: "daily-digest-claim",
          teamId: team.teamId,
          membershipId: recipient.membershipId,
          outcome: "error",
          errorCode: err instanceof Error ? err.name : "UnknownError",
        });
        continue;
      }
      if (!claimed) {
        summary.skippedAlreadySent += 1;
        continue;
      }

      try {
        await deps.chatPublisher.post(
          recipient.telegramUserId,
          null,
          deps.formatDigest(pending),
        );
        summary.sent += 1;
      } catch (err) {
        summary.failed += 1;
        deps.logger.log({
          event: "daily-digest-send",
          teamId: team.teamId,
          membershipId: recipient.membershipId,
          outcome: "error",
          errorCode: err instanceof Error ? err.name : "UnknownError",
          ...(err instanceof PublishFailedError ? { reason: err.failureClass } : {}),
        });
      }
    }
  }

  return summary;
}
