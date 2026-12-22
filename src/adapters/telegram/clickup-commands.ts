// ClickUp account commands (issue #58). The connection link and the
// confirmation code are handled in private chat only, and the identity always
// comes from the sender of the update.

import type { Bot, Context, NextFunction } from "grammy";
import { PublishFailedError, TrackerNotConnectedError } from "../../domain/errors";
import type { TeamId } from "../../domain/ids";
import type {
  ChatPublisher,
  Clock,
  Logger,
  MemberRepo,
  MembershipRepo,
  TaskTracker,
  TrackerAccounts,
  TrackerSettingsRepo,
} from "../../domain/ports";
import { listMyTasks } from "../../domain/usecases/list-my-tasks";
import { formatMyTasks } from "./clickup-format";
import { runCommand, type DomainErrorReplies } from "./command-outcome";
import { clickupCopy, commonCopy, teamResolutionCopy } from "./copy";
import { isPrivateChat } from "./team-picker";

export interface ClickUpCommandDeps {
  taskTracker?: TaskTracker;
  trackerAccounts?: TrackerAccounts;
  trackerSettingsRepo?: TrackerSettingsRepo;
  memberRepo: MemberRepo;
  membershipRepo: MembershipRepo;
  chatPublisher: ChatPublisher;
  clock: Clock;
  logger: Logger;
  // The command team resolution (group chat or private team picker).
  resolveTeam(ctx: Context, event: string): Promise<TeamId | null>;
}

// The code format the callback page shows.
const CODE = /^\s*[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}\s*$/i;

export const trackerErrorReplies: DomainErrorReplies = {
  TrackerConfirmationError: clickupCopy.badCode,
  TrackerNotConnectedError: clickupCopy.connectFirst,
  TrackerRateLimitedError: clickupCopy.rateLimited,
  TrackerUnavailableError: clickupCopy.unavailable,
};

interface TeamActionContext {
  tracker: TaskTracker;
  settings: TrackerSettingsRepo;
  teamId: TeamId;
  userId: number;
}

// An exact id, else a name (ignoring case) that only one entry has.
function pickByIdOrName<T extends { id: string; name: string }>(items: T[], wanted: string): T | null {
  const byId = items.find((item) => item.id === wanted);
  if (byId) return byId;
  const byName = items.filter((item) => item.name.toLowerCase() === wanted.toLowerCase());
  return byName.length === 1 ? byName[0]! : null;
}

export function registerClickUpCommands(bot: Bot, deps: ClickUpCommandDeps): void {
  // Common gate for the account actions: private chat, configured, and a
  // registered member of some team.
  async function accountAction(
    ctx: Context,
    event: string,
    action: (tracker: TaskTracker, userId: number, accounts: TrackerAccounts) => Promise<string>,
  ): Promise<void> {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    if (!isPrivateChat(ctx)) {
      await ctx.reply(clickupCopy.continuePrivate);
      return;
    }
    const tracker = deps.taskTracker;
    const accounts = deps.trackerAccounts;
    if (!tracker || !accounts) {
      await ctx.reply(clickupCopy.notConfigured);
      return;
    }
    await runCommand(
      { event, logger: deps.logger, reply: (text) => ctx.reply(text), errorReplies: trackerErrorReplies },
      async () => {
        if ((await deps.membershipRepo.findByUser(userId)).length === 0) {
          return { okReply: teamResolutionCopy.joinFirst };
        }
        return { okReply: await action(tracker, userId, accounts) };
      },
    );
  }

  // Gate for actions on behalf of a team (group or private chat).
  async function teamAction(
    ctx: Context,
    event: string,
    action: (context: TeamActionContext) => Promise<void>,
  ): Promise<void> {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    const tracker = deps.taskTracker;
    const settings = deps.trackerSettingsRepo;
    if (!tracker || !settings) {
      await ctx.reply(clickupCopy.notConfigured);
      return;
    }
    const teamId = await deps.resolveTeam(ctx, `${event}-team-resolution`);
    if (!teamId) return;
    try {
      // Also the membership check: the group alone does not make a caller a member.
      const member = await deps.memberRepo.findByTelegramUserId(userId);
      if (!member || !(await deps.membershipRepo.getByMember(teamId, member.id))) {
        await ctx.reply(commonCopy.notMember);
        return;
      }
      await action({ tracker, settings, teamId, userId });
      deps.logger.log({ event, outcome: "ok", teamId });
    } catch (err) {
      const errorCode = err instanceof Error ? err.name : "UnknownError";
      const reply = trackerErrorReplies[errorCode];
      deps.logger.log({ event, outcome: reply ? "refused" : "error", errorCode, teamId });
      if (!reply) throw err;
      await ctx.reply(reply);
    }
  }

  // Tracker data is personal: asked in a group, it is delivered in private.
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

  async function isAdmin(teamId: TeamId, userId: number): Promise<boolean> {
    const member = await deps.memberRepo.findByTelegramUserId(userId);
    if (!member) return false;
    return (await deps.membershipRepo.getByMember(teamId, member.id))?.role === "admin";
  }

  bot.command("mytasks", (ctx) =>
    teamAction(ctx, "clickup-my-tasks", async ({ tracker, settings, teamId, userId }) => {
      const result = await listMyTasks(
        { teamId, telegramUserId: userId },
        { taskTracker: tracker, trackerSettingsRepo: settings },
      );
      await replyPrivately(ctx, userId, formatMyTasks(result));
    }),
  );

  bot.command("clickup_workspace", async (ctx) => {
    if (!isPrivateChat(ctx)) {
      await ctx.reply(clickupCopy.continuePrivate);
      return;
    }
    await teamAction(ctx, "clickup-workspace", async ({ tracker, settings, teamId, userId }) => {
      if (!(await isAdmin(teamId, userId))) {
        await ctx.reply(clickupCopy.adminOnly);
        return;
      }
      const workspaces = await tracker.listWorkspaces(userId);
      const wanted = ctx.match.trim();
      if (!wanted) {
        await ctx.reply(clickupCopy.workspaces(workspaces.map((w) => `${w.name} (${w.id})`)));
        return;
      }
      const found = pickByIdOrName(workspaces, wanted);
      if (!found) {
        await ctx.reply(clickupCopy.workspaceNotFound);
        return;
      }
      await settings.setWorkspace(teamId, found.id, deps.clock.now());
      await ctx.reply(clickupCopy.workspaceSet(found.name));
    });
  });

  bot.command("clickup", (ctx) =>
    accountAction(ctx, "clickup-connect", async (tracker, userId, accounts) => {
      try {
        return clickupCopy.alreadyConnected((await tracker.currentUser(userId)).username);
      } catch (err) {
        if (!(err instanceof TrackerNotConnectedError)) throw err;
        return clickupCopy.connectLink((await accounts.startConnection(userId)).url);
      }
    }),
  );

  bot.command("clickup_disconnect", (ctx) =>
    accountAction(ctx, "clickup-disconnect", async (_tracker, userId, accounts) => {
      await accounts.disconnect(userId);
      return clickupCopy.disconnected;
    }),
  );

  bot.on("message:text", async (ctx, next: NextFunction) => {
    const username = bot.botInfo.username;
    const text = ctx.message.text.replace(new RegExp(`@${username}`, "gi"), "");
    if (!deps.trackerAccounts || !CODE.test(text)) {
      await next();
      return;
    }
    await accountAction(ctx, "clickup-confirm", async (_tracker, userId, accounts) => {
      await accounts.confirm(userId, text.trim());
      return clickupCopy.connected;
    });
  });
}
