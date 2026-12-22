// ClickUp account commands (issue #58). The connection link and the
// confirmation code are handled in private chat only, and the identity always
// comes from the sender of the update.

import type { Bot, Context, NextFunction } from "grammy";
import { TrackerNotConnectedError } from "../../domain/errors";
import type { TeamId } from "../../domain/ids";
import type {
  ChatPublisher,
  Clock,
  Logger,
  MemberRepo,
  MembershipRepo,
  TaskTracker,
  TrackerAccounts,
} from "../../domain/ports";
import { runCommand, type DomainErrorReplies } from "./command-outcome";
import { clickupCopy, teamResolutionCopy } from "./copy";
import { isPrivateChat } from "./team-picker";

export interface ClickUpCommandDeps {
  taskTracker?: TaskTracker;
  trackerAccounts?: TrackerAccounts;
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
