import type { Bot, Context } from "grammy";
import { PublishFailedError } from "../../domain/errors";
import type { TeamId } from "../../domain/ids";
import type {
  ChatPublisher,
  Clock,
  DigestSettingsRepo,
  GithubOrgClaimRepo,
  GithubPendingSource,
  Logger,
  MemberRepo,
  MembershipRepo,
  ProfileRepo,
  RepoTopicLinkRepo,
  TaskTracker,
  TrackerSettingsRepo,
} from "../../domain/ports";
import { listMyPending } from "../../domain/usecases/list-my-pending";
import { clickupCopy, commonCopy, digestCopy } from "./copy";
import { formatMyPending } from "./pending-format";
import { isPrivateChat } from "./team-picker";

export interface PendingCommandDeps {
  memberRepo: MemberRepo;
  membershipRepo: MembershipRepo;
  profileRepo: ProfileRepo;
  repoTopicLinkRepo: RepoTopicLinkRepo;
  githubOrgClaimRepo: GithubOrgClaimRepo;
  chatPublisher: ChatPublisher;
  clock: Clock;
  logger: Logger;
  taskTracker?: TaskTracker;
  trackerSettingsRepo?: TrackerSettingsRepo;
  githubPendingSource?: GithubPendingSource;
  digestSettingsRepo?: DigestSettingsRepo;
  resolveTeam(ctx: Context, event: string): Promise<TeamId | null>;
}

// Parses an integer UTC hour: "9", "09", "9:00", "09:00" (0..23).
export function parseUtcHour(raw: string): number | null {
  const trimmed = raw.trim();
  const match = /^(\d{1,2})(?::00)?$/.exec(trimmed);
  if (!match) return null;
  const hour = Number(match[1]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  return hour;
}

export function registerPendingCommands(bot: Bot, deps: PendingCommandDeps): void {
  async function resolveMembership(teamId: TeamId, userId: number) {
    const member = await deps.memberRepo.findByTelegramUserId(userId);
    if (!member) return null;
    return deps.membershipRepo.getByMember(teamId, member.id);
  }

  async function replyPrivately(ctx: Context, userId: number, text: string): Promise<void> {
    if (isPrivateChat(ctx)) {
      await ctx.reply(text);
      return;
    }
    try {
      await deps.chatPublisher.post(userId, null, text);
    } catch (err) {
      if (!(err instanceof PublishFailedError)) throw err;
      await ctx.reply(clickupCopy.openPrivateFirst);
      return;
    }
    await ctx.reply(clickupCopy.sentPrivately);
  }

  bot.command("pending", async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    const teamId = await deps.resolveTeam(ctx, "pending-team-resolution");
    if (!teamId) return;

    try {
      const membership = await resolveMembership(teamId, userId);
      if (!membership) {
        await ctx.reply(commonCopy.notMember);
        return;
      }

      const result = await listMyPending(
        { teamId, telegramUserId: userId },
        {
          memberRepo: deps.memberRepo,
          membershipRepo: deps.membershipRepo,
          profileRepo: deps.profileRepo,
          repoTopicLinkRepo: deps.repoTopicLinkRepo,
          githubOrgClaimRepo: deps.githubOrgClaimRepo,
          taskTracker: deps.taskTracker,
          trackerSettingsRepo: deps.trackerSettingsRepo,
          githubPendingSource: deps.githubPendingSource,
          logger: deps.logger,
        },
      );
      await replyPrivately(ctx, userId, formatMyPending(result));
      deps.logger.log({ event: "list-my-pending", outcome: "ok", teamId });
    } catch (err) {
      deps.logger.log({
        event: "list-my-pending",
        outcome: "error",
        errorCode: err instanceof Error ? err.name : "UnknownError",
        teamId,
      });
      throw err;
    }
  });

  bot.command("digest", async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    const repo = deps.digestSettingsRepo;
    if (!repo) {
      await ctx.reply(digestCopy.notConfigured);
      return;
    }

    const teamId = await deps.resolveTeam(ctx, "digest-team-resolution");
    if (!teamId) return;

    try {
      const membership = await resolveMembership(teamId, userId);
      if (!membership) {
        await ctx.reply(commonCopy.notMember);
        return;
      }

      const args = ctx.match.trim().split(/\s+/).filter(Boolean);
      const sub = args[0]?.toLowerCase();

      if (!sub) {
        const [optedOut, teamSettings] = await Promise.all([
          repo.isUserOptedOut(teamId, userId),
          repo.getTeamSettings(teamId),
        ]);
        const scheduleText =
          teamSettings && teamSettings.enabled
            ? digestCopy.teamScheduleEnabled(teamSettings.hourUtc)
            : digestCopy.teamScheduleDisabled;
        await ctx.reply(digestCopy.status(!optedOut, scheduleText));
        deps.logger.log({ event: "digest-status", outcome: "ok", teamId });
        return;
      }

      if (sub === "on" || sub === "off") {
        const optedOut = sub === "off";
        await repo.setUserOptOut(teamId, userId, optedOut, deps.clock.now());
        await ctx.reply(optedOut ? digestCopy.optedOut : digestCopy.optedIn);
        deps.logger.log({ event: `digest-${sub}`, outcome: "ok", teamId });
        return;
      }

      if (sub === "schedule") {
        if (membership.role !== "admin") {
          await ctx.reply(digestCopy.adminOnly);
          deps.logger.log({
            event: "digest-schedule",
            outcome: "refused",
            errorCode: "UnauthorizedError",
            teamId,
          });
          return;
        }
        const value = args[1]?.toLowerCase();
        if (!value) {
          await ctx.reply(digestCopy.invalidSchedule);
          return;
        }
        if (value === "off") {
          const existing = await repo.getTeamSettings(teamId);
          await repo.upsertTeamSettings({
            teamId,
            enabled: false,
            hourUtc: existing?.hourUtc ?? 9,
            updatedAt: deps.clock.now(),
          });
          await ctx.reply(digestCopy.scheduleOff);
          deps.logger.log({ event: "digest-schedule-off", outcome: "ok", teamId });
          return;
        }
        const hourUtc = parseUtcHour(value);
        if (hourUtc === null) {
          await ctx.reply(digestCopy.invalidSchedule);
          return;
        }
        await repo.upsertTeamSettings({
          teamId,
          enabled: true,
          hourUtc,
          updatedAt: deps.clock.now(),
        });
        await ctx.reply(digestCopy.scheduleSet(hourUtc));
        deps.logger.log({ event: "digest-schedule-set", outcome: "ok", teamId });
        return;
      }

      await ctx.reply(digestCopy.usage);
    } catch (err) {
      deps.logger.log({
        event: "digest-command",
        outcome: "error",
        errorCode: err instanceof Error ? err.name : "UnknownError",
        teamId,
      });
      throw err;
    }
  });
}
