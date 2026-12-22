import { describe, expect, it } from "vitest";
import { clickupCopy } from "../../../src/adapters/telegram/copy";
import { TrackerConfirmationError, TrackerNotConnectedError } from "../../../src/domain/errors";
import { fakeTaskTracker, fakeTrackerAccounts, LINK, makeClickUpBot } from "../../support/clickup-bot";

const notConnected = async (): Promise<never> => {
  throw new TrackerNotConnectedError();
};

describe("ClickUp connect and disconnect", () => {
  it("replies with a new authorization link in private chat", async () => {
    const accounts = fakeTrackerAccounts();
    const bot = await makeClickUpBot({ tracker: fakeTaskTracker({ currentUser: notConnected }), accounts });
    await bot.send("/clickup");
    expect(bot.replies).toEqual([{ chatId: 42, text: clickupCopy.connectLink(LINK) }]);
    expect(accounts.seen).toEqual([["startConnection", 42]]);
  });

  it("says so when the account is already connected", async () => {
    const accounts = fakeTrackerAccounts();
    const bot = await makeClickUpBot({ accounts });
    await bot.send("/clickup");
    expect(bot.replies[0]?.text).toBe(clickupCopy.alreadyConnected("ana"));
    expect(accounts.seen).toEqual([]);
  });

  it("never handles the link or the code in a group", async () => {
    const tracker = fakeTaskTracker({ currentUser: notConnected });
    const accounts = fakeTrackerAccounts();
    const bot = await makeClickUpBot({ tracker, accounts });
    await bot.send("/clickup", "group");
    await bot.send("/clickup_disconnect", "group");
    await bot.send("@test_bot ABCDE-12345", "group");
    expect(bot.replies.map((r) => r.text)).toEqual(Array(3).fill(clickupCopy.continuePrivate));
    expect(tracker.seen).toEqual([]);
    expect(accounts.seen).toEqual([]);
  });

  it("confirms a code with the identity of its sender", async () => {
    const accounts = fakeTrackerAccounts();
    const bot = await makeClickUpBot({ accounts });
    await bot.send(" abcde-12345 ");
    expect(accounts.seen).toEqual([["confirm", 42, "abcde-12345"]]);
    expect(bot.replies[0]?.text).toBe(clickupCopy.connected);
  });

  it("explains a wrong or expired code", async () => {
    const bot = await makeClickUpBot({
      accounts: fakeTrackerAccounts({
        confirm: async () => {
          throw new TrackerConfirmationError("refused");
        },
      }),
    });
    await bot.send("ABCDE-12345");
    expect(bot.replies[0]?.text).toBe(clickupCopy.badCode);
  });

  it("disconnects", async () => {
    const accounts = fakeTrackerAccounts();
    const bot = await makeClickUpBot({ accounts });
    await bot.send("/clickup_disconnect");
    expect(accounts.seen).toEqual([["disconnect", 42]]);
    expect(bot.replies[0]?.text).toBe(clickupCopy.disconnected);
  });

  it("requires a registered member", async () => {
    const accounts = fakeTrackerAccounts();
    const bot = await makeClickUpBot({ accounts });
    await bot.send("/clickup", "private", 99);
    await bot.send("ABCDE-12345", "private", 99);
    expect(accounts.seen).toEqual([]);
    expect(bot.replies).toHaveLength(2);
  });

  it("reports when ClickUp is not configured, and leaves other text alone", async () => {
    const bot = await makeClickUpBot({ configured: false });
    await bot.send("/clickup");
    await bot.send("ABCDE-12345");
    expect(bot.replies.map((r) => r.text)).toEqual([clickupCopy.notConfigured]);
  });
});
