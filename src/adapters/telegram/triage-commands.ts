// Telegram commands, callbacks, DM document upload, and DM draft editing for
// Phase 3 (On-Demand PR Triage, Per-User Workers AI, Explicit Memory/Skills,
// and User-Signed GitHub Reviews).

import type { Bot, Context, NextFunction } from "grammy";
import {
  GithubUnavailableError,
  MemoryLimitExceededError,
  QueueSendFailedError,
  UnauthorizedError,
  UserGithubConfirmationError,
  UserGithubNotConnectedError,
  VerdictNotFoundError,
  VerdictStaleError,
} from "../../domain/errors";
import { parseRepoReference } from "../../domain/github";
import type { RepoFullName } from "../../domain/github";
import { REPLY_MAX } from "../../domain/hackathon/format";
import type { TeamId } from "../../domain/ids";
import type {
  ChatPublisher,
  Clock,
  GithubUserReviewClient,
  Logger,
  MemberRepo,
  MembershipRepo,
  PrTriageQueue,
  PrTriageVerdictRepo,
  RepoTopicLinkRepo,
  TriageMemoryRepo,
  UserAiConnectionRepo,
  UserGithubOAuthRepo,
} from "../../domain/ports";
import {
  TEAM_BASELINE_MAX_BYTES,
  USER_TRIAGE_MEMORY_MAX_BYTES,
  assertTeamBaselineWithinLimit,
  assertUserMemoryWithinLimit,
  normalizeExtraSensitivePaths,
  totalUserMemoryBytes,
  utf8ByteLength,
} from "../../domain/triage/memory";
import { sanitizeReviewComment } from "../../domain/triage/sanitizer";
import { MAX_TRIAGE_DRAFT_CHARS } from "../../domain/usecases/run-pr-triage";
import { submitPrReview } from "../../domain/usecases/submit-pr-review";
import type { GithubUserAccounts } from "../github/user-oauth";
import type { UserAiOnboarding } from "../http/ai-connect-page";
import {
  TRIAGE_ANALYZE_PREFIX,
  TRIAGE_APPROVE_PREFIX,
  TRIAGE_CANCEL_PREFIX,
  TRIAGE_EDIT_PREFIX,
  TRIAGE_REQUEST_CHANGES_PREFIX,
} from "./chat-publisher";
import { triageCommandCopy } from "./copy";
import { isPrivateChat } from "./team-picker";

export interface TriageDocumentDownloader {
  downloadText(fileId: string, maxBytes: number): Promise<string>;
}

export interface TriageCommandDeps {
  memberRepo: MemberRepo;
  membershipRepo: MembershipRepo;
  repoTopicLinkRepo: RepoTopicLinkRepo;
  userAiConnectionRepo?: UserAiConnectionRepo;
  userAiOnboarding?: UserAiOnboarding;
  userGithubAccounts?: GithubUserAccounts;
  userGithubOAuthRepo?: UserGithubOAuthRepo;
  githubUserReviewClient?: GithubUserReviewClient;
  triageMemoryRepo?: TriageMemoryRepo;
  prTriageVerdictRepo?: PrTriageVerdictRepo;
  prTriageQueue?: PrTriageQueue;
  documentDownloader?: TriageDocumentDownloader;
  chatPublisher: ChatPublisher;
  clock: Clock;
  logger: Logger;
  resolveTeam(ctx: Context, event: string): Promise<TeamId | null>;
}

function fitTelegramLimit(text: string, maxChars = REPLY_MAX): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1)}…`;
}

function parseAnalyzeCallback(data: string): { repo: RepoFullName; prNumber: number } | null {
  if (!data.startsWith(TRIAGE_ANALYZE_PREFIX)) return null;
  const rest = data.slice(TRIAGE_ANALYZE_PREFIX.length);
  const colonIdx = rest.lastIndexOf(":");
  if (colonIdx <= 0) return null;
  const rawRepo = rest.slice(0, colonIdx);
  const rawPr = rest.slice(colonIdx + 1);
  const prNumber = Number(rawPr);
  if (!Number.isInteger(prNumber) || prNumber <= 0) return null;
  const repo = parseRepoReference(rawRepo);
  if (!repo) return null;
  return { repo, prNumber };
}

export function createTelegramDocumentDownloader(
  api: Bot["api"],
  botToken: string,
  fetchFn: typeof fetch = (input, init) => fetch(input, init),
): TriageDocumentDownloader {
  return {
    async downloadText(fileId: string, maxBytes: number): Promise<string> {
      const file = await api.getFile(fileId);
      if (typeof file.file_size === "number" && file.file_size > maxBytes) {
        throw new MemoryLimitExceededError(
          `Uploaded file exceeds ${maxBytes} bytes`,
          file.file_size,
          maxBytes,
        );
      }
      if (!file.file_path) {
        throw new Error("Telegram file path missing");
      }
      const res = await fetchFn(
        `https://api.telegram.org/file/bot${botToken}/${file.file_path}`,
        { signal: AbortSignal.timeout(10_000) },
      );
      if (!res.ok) {
        throw new Error("Telegram file download failed");
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        throw new MemoryLimitExceededError(
          `Uploaded file exceeds ${maxBytes} bytes`,
          buf.byteLength,
          maxBytes,
        );
      }
      return new TextDecoder().decode(buf);
    },
  };
}

export function registerTriageCommands(bot: Bot, deps: TriageCommandDeps): void {
  // --- /ai connect | disconnect | status (DM only) ---
  bot.command("ai", async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    if (!isPrivateChat(ctx)) {
      await ctx.reply(triageCommandCopy.aiPrivateOnly);
      return;
    }

    const arg = (ctx.match ?? "").trim().toLowerCase();
    if (arg === "connect") {
      if (!deps.userAiOnboarding) {
        await ctx.reply(triageCommandCopy.aiNotConfigured);
        return;
      }
      const memberships = await deps.membershipRepo.findByUser(userId);
      if (memberships.length === 0) {
        await ctx.reply(triageCommandCopy.aiJoinFirst);
        return;
      }
      const { url } = await deps.userAiOnboarding.createConnectLink(userId);
      await ctx.reply(triageCommandCopy.aiConnectLink(url));
      deps.logger.log({ event: "ai-connect-link", outcome: "ok" });
      return;
    }

    if (arg === "disconnect") {
      if (deps.userAiOnboarding) {
        await deps.userAiOnboarding.disconnect(userId);
      } else if (deps.userAiConnectionRepo) {
        await deps.userAiConnectionRepo.deleteCredentials(userId);
      }
      await ctx.reply(triageCommandCopy.aiDisconnected);
      deps.logger.log({ event: "ai-disconnect", outcome: "ok" });
      return;
    }

    if (arg === "status" || arg === "") {
      const connected = deps.userAiConnectionRepo
        ? await deps.userAiConnectionRepo.hasConnection(userId)
        : false;
      await ctx.reply(
        connected
          ? triageCommandCopy.aiStatusConnected
          : triageCommandCopy.aiStatusDisconnected,
      );
      return;
    }

    await ctx.reply(triageCommandCopy.aiUsage);
  });

  // --- /github connect | confirm <code> | disconnect | status (DM only) ---
  bot.command("github", async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    if (!isPrivateChat(ctx)) {
      await ctx.reply(triageCommandCopy.githubPrivateOnly);
      return;
    }
    if (!deps.userGithubAccounts) {
      await ctx.reply(triageCommandCopy.githubNotConfigured);
      return;
    }

    const rawArg = (ctx.match ?? "").trim();
    const [sub, ...rest] = rawArg.split(/\s+/);
    const cmd = (sub ?? "").toLowerCase();

    if (cmd === "connect") {
      const memberships = await deps.membershipRepo.findByUser(userId);
      if (memberships.length === 0) {
        await ctx.reply(triageCommandCopy.githubJoinFirst);
        return;
      }
      const { url } = await deps.userGithubAccounts.startConnection(userId);
      await ctx.reply(triageCommandCopy.githubConnectLink(url));
      deps.logger.log({ event: "github-oauth-start", outcome: "ok" });
      return;
    }

    if (cmd === "confirm") {
      const code = rest.join("").trim();
      if (!code) {
        await ctx.reply(triageCommandCopy.githubConfirmUsage);
        return;
      }
      try {
        const { githubLogin } = await deps.userGithubAccounts.confirm(userId, code);
        await ctx.reply(triageCommandCopy.githubConnected(githubLogin));
        deps.logger.log({ event: "github-oauth-confirm", outcome: "ok" });
      } catch (err) {
        if (err instanceof UserGithubConfirmationError) {
          await ctx.reply(triageCommandCopy.githubBadCode);
          deps.logger.log({ event: "github-oauth-confirm", outcome: "refused" });
          return;
        }
        throw err;
      }
      return;
    }

    if (cmd === "disconnect") {
      await deps.userGithubAccounts.disconnect(userId);
      await ctx.reply(triageCommandCopy.githubDisconnected);
      deps.logger.log({ event: "github-oauth-disconnect", outcome: "ok" });
      return;
    }

    if (cmd === "status" || cmd === "") {
      const login = await deps.userGithubAccounts.getConnectedLogin(userId);
      await ctx.reply(
        login
          ? triageCommandCopy.githubStatusConnected(login)
          : triageCommandCopy.githubStatusDisconnected,
      );
      return;
    }

    await ctx.reply(triageCommandCopy.githubUsage);
  });

  // --- /cancel (DM escape from pending-edit mode without voiding the verdict) ---
  bot.command("cancel", async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined || !isPrivateChat(ctx) || !deps.prTriageVerdictRepo) return;
    const cleared = await deps.prTriageVerdictRepo.clearPendingEditForUser(
      userId,
      deps.clock.now(),
    );
    await ctx.reply(
      cleared ? triageCommandCopy.editCancelled : triageCommandCopy.noPendingEdit,
    );
  });

  // --- /memory show | set | append | prefs | clear (DM only) ---
  bot.command("memory", async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    if (!isPrivateChat(ctx)) {
      await ctx.reply(triageCommandCopy.memoryPrivateOnly);
      return;
    }
    if (!deps.triageMemoryRepo) {
      await ctx.reply(triageCommandCopy.memoryUnavailable);
      return;
    }

    const raw = (ctx.match ?? "").trim();
    const spaceIdx = raw.indexOf(" ");
    const sub = (spaceIdx === -1 ? raw : raw.slice(0, spaceIdx)).toLowerCase();
    const value = spaceIdx === -1 ? "" : raw.slice(spaceIdx + 1).trim();

    if (sub === "" || sub === "show") {
      const mem = await deps.triageMemoryRepo.getUserMemory(userId);
      if (!mem || (!mem.preferences && !mem.criteria && !mem.skillMd)) {
        await ctx.reply(triageCommandCopy.memoryEmpty);
        return;
      }
      const bytes = totalUserMemoryBytes({
        preferences: mem.preferences,
        criteria: mem.criteria,
        skillMd: mem.skillMd,
      });
      const parts = [
        triageCommandCopy.memoryHeader(bytes, USER_TRIAGE_MEMORY_MAX_BYTES),
        mem.preferences ? `\n${triageCommandCopy.memoryPrefsLabel}\n${mem.preferences}` : "",
        mem.criteria ? `\n${triageCommandCopy.memoryCriteriaLabel}\n${mem.criteria}` : "",
        mem.skillMd ? `\n${triageCommandCopy.memorySkillLabel}\n${mem.skillMd}` : "",
      ].filter(Boolean);
      await ctx.reply(fitTelegramLimit(parts.join("\n")));
      return;
    }

    if (sub === "clear") {
      await deps.triageMemoryRepo.clearUserMemory(userId);
      await ctx.reply(triageCommandCopy.memoryCleared);
      return;
    }

    if (sub === "set" || sub === "append" || sub === "prefs") {
      if (!value) {
        await ctx.reply(triageCommandCopy.memorySubUsage(sub));
        return;
      }
      const existing = await deps.triageMemoryRepo.getUserMemory(userId);
      const next = {
        preferences: existing?.preferences ?? "",
        criteria: existing?.criteria ?? "",
        skillMd: existing?.skillMd ?? "",
      };
      if (sub === "set") {
        next.criteria = value;
      } else if (sub === "append") {
        next.criteria = next.criteria ? `${next.criteria}\n${value}` : value;
      } else {
        next.preferences = value;
      }

      try {
        const bytes = assertUserMemoryWithinLimit(next);
        await deps.triageMemoryRepo.saveUserMemory(userId, next, deps.clock.now());
        await ctx.reply(triageCommandCopy.memoryUpdated(bytes, USER_TRIAGE_MEMORY_MAX_BYTES));
      } catch (err) {
        if (err instanceof MemoryLimitExceededError) {
          await ctx.reply(
            triageCommandCopy.memoryLimitExceeded(
              USER_TRIAGE_MEMORY_MAX_BYTES,
              err.actualBytes,
            ),
          );
          return;
        }
        throw err;
      }
      return;
    }

    await ctx.reply(triageCommandCopy.memoryUsage);
  });

  // --- /triage baseline <text> | paths <owner/repo> <p1,p2> (admin only) ---
  bot.command("triage", async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    if (!deps.triageMemoryRepo) {
      await ctx.reply(triageCommandCopy.triageUnavailable);
      return;
    }

    const teamId = await deps.resolveTeam(ctx, "triage-config-team-resolution");
    if (!teamId) return;

    const member = await deps.memberRepo.findByTelegramUserId(userId);
    const membership = member
      ? await deps.membershipRepo.getByMember(teamId, member.id)
      : null;
    if (!membership || membership.role !== "admin") {
      await ctx.reply(triageCommandCopy.triageAdminOnly);
      return;
    }

    const raw = (ctx.match ?? "").trim();
    const spaceIdx = raw.indexOf(" ");
    const sub = (spaceIdx === -1 ? raw : raw.slice(0, spaceIdx)).toLowerCase();
    const rest = spaceIdx === -1 ? "" : raw.slice(spaceIdx + 1).trim();

    if (sub === "baseline") {
      if (!rest) {
        const current = await deps.triageMemoryRepo.getTeamBaseline(teamId);
        await ctx.reply(
          fitTelegramLimit(
            current?.criteria
              ? triageCommandCopy.baselineCurrent(current.criteria)
              : triageCommandCopy.baselineEmpty,
          ),
        );
        return;
      }
      try {
        assertTeamBaselineWithinLimit(rest);
        await deps.triageMemoryRepo.saveTeamBaseline(teamId, rest, deps.clock.now());
        await ctx.reply(triageCommandCopy.baselineUpdated);
      } catch (err) {
        if (err instanceof MemoryLimitExceededError) {
          await ctx.reply(
            triageCommandCopy.baselineLimitExceeded(
              TEAM_BASELINE_MAX_BYTES,
              err.actualBytes,
            ),
          );
          return;
        }
        throw err;
      }
      return;
    }

    if (sub === "paths") {
      const parts = rest.split(/\s+/);
      const repoRef = parts[0] ?? "";
      const repo = parseRepoReference(repoRef);
      if (!repo) {
        await ctx.reply(triageCommandCopy.pathsUsage);
        return;
      }
      const rawPaths = parts.slice(1).join(" ");
      if (!rawPaths) {
        const current = await deps.triageMemoryRepo.getRepoRules(teamId, repo);
        await ctx.reply(
          current && current.extraSensitivePaths.length > 0
            ? triageCommandCopy.pathsCurrent(repo, current.extraSensitivePaths.join(", "))
            : triageCommandCopy.pathsEmpty(repo),
        );
        return;
      }
      const paths = normalizeExtraSensitivePaths(rawPaths.split(/[,\s]+/));
      await deps.triageMemoryRepo.saveRepoRules(teamId, repo, paths, deps.clock.now());
      await ctx.reply(
        triageCommandCopy.pathsUpdated(
          repo,
          paths.join(", ") || triageCommandCopy.pathsNone,
        ),
      );
      return;
    }

    await ctx.reply(triageCommandCopy.triageUsage);
  });

  // --- DM .md skill file upload (capped at 8 KB) ---
  bot.on("message:document", async (ctx, next: NextFunction) => {
    if (!isPrivateChat(ctx)) {
      await next();
      return;
    }
    const doc = ctx.message?.document;
    const userId = ctx.from?.id;
    if (!doc || userId === undefined || !deps.triageMemoryRepo || !deps.documentDownloader) {
      await next();
      return;
    }
    const fileName = (doc.file_name ?? "").toLowerCase();
    if (!fileName.endsWith(".md")) {
      await next();
      return;
    }

    if (typeof doc.file_size === "number" && doc.file_size > USER_TRIAGE_MEMORY_MAX_BYTES) {
      await ctx.reply(triageCommandCopy.skillTooLarge(USER_TRIAGE_MEMORY_MAX_BYTES));
      return;
    }

    try {
      const content = await deps.documentDownloader.downloadText(
        doc.file_id,
        USER_TRIAGE_MEMORY_MAX_BYTES,
      );
      if (utf8ByteLength(content) > USER_TRIAGE_MEMORY_MAX_BYTES) {
        await ctx.reply(triageCommandCopy.skillTooLarge(USER_TRIAGE_MEMORY_MAX_BYTES));
        return;
      }
      const existing = await deps.triageMemoryRepo.getUserMemory(userId);
      const nextMem = {
        preferences: existing?.preferences ?? "",
        criteria: existing?.criteria ?? "",
        skillMd: content,
      };
      const bytes = assertUserMemoryWithinLimit(nextMem);
      await deps.triageMemoryRepo.saveUserMemory(userId, nextMem, deps.clock.now());
      await ctx.reply(triageCommandCopy.skillSaved(bytes, USER_TRIAGE_MEMORY_MAX_BYTES));
    } catch (err) {
      if (err instanceof MemoryLimitExceededError) {
        await ctx.reply(
          triageCommandCopy.memoryLimitExceeded(
            USER_TRIAGE_MEMORY_MAX_BYTES,
            err.actualBytes,
          ),
        );
        return;
      }
      deps.logger.log({
        event: "memory-skill-upload",
        outcome: "error",
        errorCode: err instanceof Error ? err.name : "UnknownError",
      });
      await ctx.reply(triageCommandCopy.skillProcessError);
    }
  });

  // --- Callback queries: Analizar PR & Verdict actions ---
  bot.on("callback_query:data", async (ctx, next: NextFunction) => {
    const data = ctx.callbackQuery.data;
    const userId = ctx.from?.id;
    const chatId = ctx.callbackQuery.message?.chat.id;
    const messageId = ctx.callbackQuery.message?.message_id;

    if (data.startsWith(TRIAGE_ANALYZE_PREFIX)) {
      if (userId === undefined || chatId === undefined) {
        await ctx.answerCallbackQuery();
        return;
      }
      const target = parseAnalyzeCallback(data);
      if (!target) {
        await ctx.answerCallbackQuery({ text: triageCommandCopy.analyzeInvalid });
        return;
      }
      if (!deps.prTriageQueue) {
        await ctx.answerCallbackQuery({ text: triageCommandCopy.analyzeNotConfigured });
        return;
      }

      await ctx.answerCallbackQuery({ text: triageCommandCopy.analyzeStarted });

      const memberships = await deps.membershipRepo.findByUser(userId);
      let matchedTeamId: TeamId | null = null;
      for (const m of memberships) {
        const link = await deps.repoTopicLinkRepo.get(m.teamId, target.repo);
        if (link) {
          matchedTeamId = m.teamId;
          break;
        }
      }
      if (!matchedTeamId) {
        await deps.chatPublisher.post(
          chatId,
          null,
          triageCommandCopy.analyzeRepoNotFound(target.repo),
        );
        return;
      }

      try {
        await deps.prTriageQueue.enqueue({
          v: 1,
          kind: "pr-triage",
          teamId: matchedTeamId,
          repo: target.repo,
          prNumber: target.prNumber,
          telegramUserId: userId,
          chatId,
        });
        deps.logger.log({
          event: "pr-triage-enqueue",
          teamId: matchedTeamId,
          outcome: "ok",
        });
      } catch (err) {
        if (err instanceof QueueSendFailedError) {
          deps.logger.log({
            event: "pr-triage-enqueue",
            teamId: matchedTeamId,
            outcome: "error",
            errorCode: "QueueSendFailedError",
          });
          await deps.chatPublisher.post(
            chatId,
            null,
            triageCommandCopy.analyzeEnqueueFailed(target.repo, target.prNumber),
          );
          return;
        }
        throw err;
      }
      return;
    }

    if (
      data.startsWith(TRIAGE_APPROVE_PREFIX) ||
      data.startsWith(TRIAGE_REQUEST_CHANGES_PREFIX) ||
      data.startsWith(TRIAGE_EDIT_PREFIX) ||
      data.startsWith(TRIAGE_CANCEL_PREFIX)
    ) {
      if (userId === undefined || chatId === undefined) {
        await ctx.answerCallbackQuery();
        return;
      }
      if (!deps.prTriageVerdictRepo) {
        await ctx.answerCallbackQuery({ text: triageCommandCopy.actionUnavailable });
        return;
      }

      if (data.startsWith(TRIAGE_CANCEL_PREFIX)) {
        const verdictId = data.slice(TRIAGE_CANCEL_PREFIX.length);
        const verdict = await deps.prTriageVerdictRepo.findById(verdictId);
        if (verdict && verdict.telegramUserId === userId) {
          await deps.prTriageVerdictRepo.markVoided(verdictId, deps.clock.now());
        }
        await ctx.answerCallbackQuery({ text: triageCommandCopy.verdictCancelled });
        if (messageId !== undefined) {
          await deps.chatPublisher.clearButtons(chatId, messageId).catch(() => {});
        }
        return;
      }

      if (data.startsWith(TRIAGE_EDIT_PREFIX)) {
        const verdictId = data.slice(TRIAGE_EDIT_PREFIX.length);
        const ok = await deps.prTriageVerdictRepo.markPendingEdit(
          verdictId,
          userId,
          true,
          deps.clock.now(),
        );
        if (!ok) {
          await ctx.answerCallbackQuery({ text: triageCommandCopy.verdictExpired });
          return;
        }
        await ctx.answerCallbackQuery({ text: triageCommandCopy.editPromptCallback });
        await deps.chatPublisher.post(chatId, null, triageCommandCopy.editPromptMessage);
        return;
      }

      const isApprove = data.startsWith(TRIAGE_APPROVE_PREFIX);
      const verdictId = isApprove
        ? data.slice(TRIAGE_APPROVE_PREFIX.length)
        : data.slice(TRIAGE_REQUEST_CHANGES_PREFIX.length);

      if (!deps.userGithubOAuthRepo || !deps.githubUserReviewClient) {
        await ctx.answerCallbackQuery({ text: triageCommandCopy.githubOAuthMissing });
        return;
      }

      await ctx.answerCallbackQuery({ text: triageCommandCopy.reviewSubmitting });

      try {
        const result = await submitPrReview(
          {
            verdictId,
            telegramUserId: userId,
            event: isApprove ? "APPROVE" : "REQUEST_CHANGES",
          },
          {
            verdictRepo: deps.prTriageVerdictRepo,
            userGithubOAuthRepo: deps.userGithubOAuthRepo,
            githubUserReviewClient: deps.githubUserReviewClient,
            clock: deps.clock,
            getValidAccessToken: deps.userGithubAccounts
              ? (uid) => deps.userGithubAccounts!.getValidAccessToken(uid)
              : undefined,
          },
        );
        if (messageId !== undefined) {
          await deps.chatPublisher.clearButtons(chatId, messageId).catch(() => {});
        }
        const actionLabel =
          result.event === "APPROVE"
            ? triageCommandCopy.actionApproved
            : triageCommandCopy.actionRequestedChanges;
        await deps.chatPublisher.post(
          chatId,
          null,
          triageCommandCopy.reviewSubmitted(
            actionLabel,
            result.repo,
            result.prNumber,
            result.headSha.slice(0, 7),
            result.githubLogin,
          ),
        );
        deps.logger.log({ event: "pr-review-submit", outcome: "ok" });
      } catch (err) {
        if (err instanceof UserGithubNotConnectedError) {
          await deps.chatPublisher.post(chatId, null, triageCommandCopy.reviewConnectGithubFirst);
          return;
        }
        if (err instanceof VerdictStaleError) {
          if (messageId !== undefined) {
            await deps.chatPublisher.clearButtons(chatId, messageId).catch(() => {});
          }
          const reasonText =
            err.reason === "sha-mismatch"
              ? triageCommandCopy.reviewStaleSha
              : err.reason === "voided"
                ? triageCommandCopy.reviewStaleVoided
                : err.reason === "submitted"
                  ? triageCommandCopy.reviewStaleSubmitted
                  : triageCommandCopy.reviewStaleExpired;
          await deps.chatPublisher.post(chatId, null, `⚠️ ${reasonText}`);
          return;
        }
        if (err instanceof VerdictNotFoundError || err instanceof UnauthorizedError) {
          await deps.chatPublisher.post(chatId, null, triageCommandCopy.reviewNotFound);
          return;
        }
        if (err instanceof GithubUnavailableError) {
          deps.logger.log({
            event: "pr-review-submit",
            outcome: "error",
            errorCode: "GithubUnavailableError",
            reason: err.reason,
          });
          await deps.chatPublisher.post(chatId, null, triageCommandCopy.reviewGithubFailed);
          return;
        }
        throw err;
      }
      return;
    }

    await next();
  });

  // --- DM text reply handler for editing a drafted `request_changes` comment ---
  // Scoped to a 15-minute edit window (`PENDING_EDIT_WINDOW_MS`); `/cancel` exits
  // without voiding the verdict.
  bot.on("message:text", async (ctx, next: NextFunction) => {
    if (!isPrivateChat(ctx)) {
      await next();
      return;
    }
    const text = ctx.message?.text;
    const userId = ctx.from?.id;
    const chatId = ctx.chat?.id;
    if (!text || text.startsWith("/") || userId === undefined || chatId === undefined) {
      await next();
      return;
    }
    if (!deps.prTriageVerdictRepo) {
      await next();
      return;
    }

    const pending = await deps.prTriageVerdictRepo.findPendingEditForUser(
      userId,
      deps.clock.now(),
    );
    if (!pending) {
      await next();
      return;
    }

    const sanitized = fitTelegramLimit(
      sanitizeReviewComment(text),
      MAX_TRIAGE_DRAFT_CHARS,
    );
    if (!sanitized) {
      await ctx.reply(triageCommandCopy.draftEmptyAfterSanitize);
      return;
    }

    const updated = await deps.prTriageVerdictRepo.updateDraftComment(
      pending.id,
      userId,
      sanitized,
      deps.clock.now(),
    );
    if (!updated) {
      await ctx.reply(triageCommandCopy.verdictExpired);
      return;
    }

    await deps.chatPublisher.post(
      chatId,
      null,
      fitTelegramLimit(
        triageCommandCopy.draftUpdated(
          pending.repo,
          pending.prNumber,
          pending.headSha.slice(0, 7),
          sanitized,
        ),
      ),
      {
        triageVerdict: {
          verdictId: pending.id,
          verdict: "request_changes",
          edited: true,
        },
      },
    );
  });
}
