// On-demand PR triage use case (Phase 3).
// Runs deterministic pre-filter BEFORE any LLM call, uses ONLY per-user
// Workers AI credentials (NEVER falls back to shared `env.AI`), applies
// No-AI-Attribution sanitization, persists the verdict bound to head_sha,
// and DMs the user with interactive actions.

import { triageCopy } from "../copy";
import {
  GithubUnavailableError,
  PublishFailedError,
  UserAiQuotaExceededError,
  UserAiUnavailableError,
} from "../errors";
import type { JobOutcome, PrTriageJobMessage, PrTriageVerdict } from "../entities";
import { REPLY_MAX } from "../hackathon/format";
import type {
  ChatPublisher,
  Clock,
  GithubPrReader,
  IdGen,
  Logger,
  PerUserWorkersAiClient,
  PrTriageVerdictRepo,
  TriageMemoryRepo,
  UserAiConnectionRepo,
} from "../ports";
import {
  evaluatePrPreFilter,
  type PreFilterReason,
} from "../triage/pre-filter";
import { buildPrTriageMessages, parsePrTriageOutput } from "../triage/prompt";
import { sanitizeReviewComment } from "../triage/sanitizer";

export const PR_TRIAGE_MODEL_PRIMARY = "@cf/zai-org/glm-4.7-flash";
export const PR_TRIAGE_MODEL_FALLBACK = "@cf/qwen/qwen3-30b-a3b-fp8";
export const PR_TRIAGE_VERDICT_TTL_MS = 24 * 60 * 60 * 1000;
export const PR_TRIAGE_LLM_TIMEOUT_MS = 45_000;
export const PR_TRIAGE_RETRY_DELAY_S = 15;
// Stored summary and drafted comment are bounded so the DM always displays the
// exact full draft that Approve / Request changes submits, plus the PR URL,
// within Telegram's 4096-character limit.
export const MAX_TRIAGE_SUMMARY_CHARS = 900;
export const MAX_TRIAGE_DRAFT_CHARS = 2400;

export interface RunPrTriageDeps {
  githubPrReader: GithubPrReader;
  userAiConnectionRepo: UserAiConnectionRepo;
  workersAiClient: PerUserWorkersAiClient;
  triageMemoryRepo: TriageMemoryRepo;
  verdictRepo: PrTriageVerdictRepo;
  chatPublisher: ChatPublisher;
  clock: Clock;
  idGen: IdGen;
  logger: Logger;
  primaryModel?: string;
  fallbackModel?: string;
}

function fitTelegramLimit(text: string, maxChars = REPLY_MAX): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1)}…`;
}

function formatPreFilterReason(reason: PreFilterReason): string {
  switch (reason.kind) {
    case "draft":
      return triageCopy.reasonDraft;
    case "ci_failing":
      return triageCopy.reasonCiFailing;
    case "ci_unavailable":
      return triageCopy.reasonCiUnavailable;
    case "files_truncated":
      return triageCopy.reasonFilesTruncated;
    case "lines_exceeded":
      return triageCopy.reasonLinesExceeded(reason.totalLines, reason.maxLines);
    case "sensitive_path":
      return triageCopy.reasonSensitivePath(reason.matchedPattern, reason.path);
  }
}

function formatReviewLocallyMessage(
  repo: string,
  prNumber: number,
  title: string,
  url: string,
  reasons: readonly PreFilterReason[],
): string {
  const header = [
    triageCopy.reviewLocallyHeader(repo, prNumber),
    fitTelegramLimit(title, 300),
    "",
    triageCopy.preFilterIntro,
  ].join("\n");
  const footer = `\n\n${url}`;
  const reasonsBudget = Math.max(100, REPLY_MAX - header.length - 1 - footer.length);
  const reasonsBlock = fitTelegramLimit(
    reasons.map(formatPreFilterReason).join("\n"),
    reasonsBudget,
  );
  return `${header}\n${reasonsBlock}${footer}`;
}

function formatVerdictMessage(
  verdict: PrTriageVerdict,
  title: string,
  url: string,
  diffTruncated: boolean,
): string {
  const header =
    verdict.verdict === "approve"
      ? triageCopy.verdictApproveHeader(verdict.repo, verdict.prNumber)
      : verdict.verdict === "request_changes"
        ? triageCopy.verdictRequestChangesHeader(verdict.repo, verdict.prNumber)
        : triageCopy.verdictReviewLocallyHeader(verdict.repo, verdict.prNumber);

  const lines = [
    header,
    title,
    triageCopy.shaLine(verdict.headSha.slice(0, 7)),
  ];

  if (diffTruncated) {
    lines.push("", triageCopy.diffTruncatedWarning);
  }

  lines.push("", `${triageCopy.summaryLabel}\n${verdict.summary}`);

  if (verdict.verdict !== "review_locally" && verdict.draftedComment) {
    lines.push("", `${triageCopy.draftedCommentLabel}\n${verdict.draftedComment}`);
  }

  lines.push("", url);
  return fitTelegramLimit(lines.join("\n"));
}

export async function runPrTriage(
  message: PrTriageJobMessage,
  attempt: number,
  deps: RunPrTriageDeps,
): Promise<JobOutcome> {
  const now = deps.clock.now();
  const primaryModel = deps.primaryModel ?? PR_TRIAGE_MODEL_PRIMARY;
  const fallbackModel = deps.fallbackModel ?? PR_TRIAGE_MODEL_FALLBACK;

  let pr;
  try {
    pr = await deps.githubPrReader.getPullRequest(message.repo, message.prNumber);
  } catch (err) {
    if (err instanceof GithubUnavailableError) {
      deps.logger.log({
        event: "pr-triage",
        teamId: message.teamId,
        outcome: "error",
        errorCode: "GithubUnavailableError",
        reason: err.reason,
      });
      if (attempt < 3 && (err.reason === "network" || err.reason === "rate-limited")) {
        return { kind: "retry", delaySeconds: PR_TRIAGE_RETRY_DELAY_S };
      }
      await safeDmNotice(
        deps,
        message.chatId,
        triageCopy.githubReadFailed(message.repo, message.prNumber),
      );
      return { kind: "ack" };
    }
    throw err;
  }

  if (pr.state !== "open") {
    await safeDmNotice(
      deps,
      message.chatId,
      triageCopy.prNotOpen(message.repo, message.prNumber, pr.url),
    );
    return { kind: "ack" };
  }

  // Deterministic pre-filter BEFORE any LLM call or credential check.
  // Include BOTH `filename` and `previousFilename` so renames out of sensitive
  // directories cannot bypass the gate.
  const changedPaths: string[] = [];
  for (const f of pr.files) {
    changedPaths.push(f.filename);
    if (f.previousFilename) {
      changedPaths.push(f.previousFilename);
    }
  }

  const repoRules = await deps.triageMemoryRepo.getRepoRules(message.teamId, message.repo);
  const preFilter = evaluatePrPreFilter({
    isDraft: pr.isDraft,
    ciState: pr.ciState,
    totalChangedLines: pr.totalChangedLines,
    changedPaths,
    filesTruncated: pr.filesTruncated,
    extraSensitivePaths: repoRules?.extraSensitivePaths,
  });

  if (preFilter.route === "review_locally") {
    const verdict: PrTriageVerdict = {
      id: deps.idGen.newId(),
      teamId: message.teamId,
      repo: message.repo,
      prNumber: message.prNumber,
      headSha: pr.headSha,
      telegramUserId: message.telegramUserId,
      status: "active",
      verdict: "review_locally",
      summary: preFilter.reasons.map(formatPreFilterReason).join("\n"),
      draftedComment: "",
      pendingEdit: false,
      dmMessageId: null,
      expiresAt: now + PR_TRIAGE_VERDICT_TTL_MS,
      createdAt: now,
      updatedAt: now,
    };
    await deps.verdictRepo.create(verdict);
    const dmText = formatReviewLocallyMessage(
      message.repo,
      message.prNumber,
      pr.title,
      pr.url,
      preFilter.reasons,
    );
    await safeDmNotice(deps, message.chatId, dmText);
    deps.logger.log({
      event: "pr-triage",
      teamId: message.teamId,
      outcome: "ok",
      reason: "pre-filter:review_locally",
    });
    return { kind: "ack" };
  }

  // Per-user Workers AI credentials ONLY. NEVER fall back to shared env.AI.
  const credentials = await deps.userAiConnectionRepo.getCredentials(message.telegramUserId);
  if (!credentials) {
    await safeDmNotice(
      deps,
      message.chatId,
      triageCopy.aiNotConnected(message.repo, message.prNumber),
    );
    deps.logger.log({
      event: "pr-triage",
      teamId: message.teamId,
      outcome: "refused",
      reason: "user-ai-not-connected",
    });
    return { kind: "ack" };
  }

  const [teamBaseline, userMemory] = await Promise.all([
    deps.triageMemoryRepo.getTeamBaseline(message.teamId),
    deps.triageMemoryRepo.getUserMemory(message.telegramUserId),
  ]);

  const builtPrompt = buildPrTriageMessages({
    repo: pr.repo,
    prNumber: pr.prNumber,
    title: pr.title,
    body: pr.body,
    headSha: pr.headSha,
    ciState: pr.ciState,
    totalChangedLines: pr.totalChangedLines,
    changedFiles: pr.files,
    teamBaseline: teamBaseline?.criteria,
    userMemory: userMemory
      ? {
          preferences: userMemory.preferences,
          criteria: userMemory.criteria,
          skillMd: userMemory.skillMd,
        }
      : undefined,
  });

  const modelsToTry = [primaryModel, fallbackModel].filter(
    (m, idx, arr) => m && arr.indexOf(m) === idx,
  );
  let parsed = null;
  let quotaExhausted = false;
  let authFailed = false;

  for (const modelId of modelsToTry) {
    try {
      const rawText = await deps.workersAiClient.runChat(
        credentials,
        modelId,
        builtPrompt.messages,
        AbortSignal.timeout(PR_TRIAGE_LLM_TIMEOUT_MS),
      );
      parsed = parsePrTriageOutput(rawText);
      if (parsed) break;
    } catch (err) {
      if (err instanceof UserAiQuotaExceededError) {
        quotaExhausted = true;
        break;
      }
      if (err instanceof UserAiUnavailableError) {
        if (err.reason === "auth-failed") {
          authFailed = true;
          break;
        }
        continue;
      }
      throw err;
    }
  }

  if (quotaExhausted) {
    await safeDmNotice(
      deps,
      message.chatId,
      triageCopy.aiQuotaExhausted(message.repo, message.prNumber, pr.url),
    );
    deps.logger.log({
      event: "pr-triage",
      teamId: message.teamId,
      outcome: "refused",
      errorCode: "UserAiQuotaExceededError",
    });
    return { kind: "ack" };
  }

  if (authFailed) {
    await safeDmNotice(deps, message.chatId, triageCopy.aiAuthFailed);
    deps.logger.log({
      event: "pr-triage",
      teamId: message.teamId,
      outcome: "error",
      errorCode: "UserAiUnavailableError",
      reason: "auth-failed",
    });
    return { kind: "ack" };
  }

  if (!parsed) {
    await safeDmNotice(
      deps,
      message.chatId,
      triageCopy.invalidOutput(message.repo, message.prNumber, pr.url),
    );
    deps.logger.log({
      event: "pr-triage",
      teamId: message.teamId,
      outcome: "error",
      reason: "invalid-triage-output",
    });
    return { kind: "ack" };
  }

  const verdict: PrTriageVerdict = {
    id: deps.idGen.newId(),
    teamId: message.teamId,
    repo: message.repo,
    prNumber: message.prNumber,
    headSha: pr.headSha,
    telegramUserId: message.telegramUserId,
    status: "active",
    verdict: parsed.verdict,
    summary: fitTelegramLimit(sanitizeReviewComment(parsed.summary), MAX_TRIAGE_SUMMARY_CHARS),
    draftedComment: fitTelegramLimit(
      sanitizeReviewComment(parsed.draftedComment),
      MAX_TRIAGE_DRAFT_CHARS,
    ),
    pendingEdit: false,
    dmMessageId: null,
    expiresAt: now + PR_TRIAGE_VERDICT_TTL_MS,
    createdAt: now,
    updatedAt: now,
  };

  await deps.verdictRepo.create(verdict);

  const dmText = formatVerdictMessage(verdict, pr.title, pr.url, builtPrompt.truncated);
  try {
    const dmMessageId = await deps.chatPublisher.post(
      message.chatId,
      null,
      dmText,
      verdict.verdict === "review_locally"
        ? undefined
        : {
            triageVerdict: {
              verdictId: verdict.id,
              verdict: verdict.verdict,
            },
          },
    );
    await deps.verdictRepo.setDmMessageId(verdict.id, dmMessageId);
  } catch (err) {
    if (err instanceof PublishFailedError) {
      deps.logger.log({
        event: "pr-triage",
        teamId: message.teamId,
        outcome: "error",
        errorCode: "PublishFailedError",
        reason: err.failureClass,
      });
      return { kind: "ack" };
    }
    throw err;
  }

  deps.logger.log({
    event: "pr-triage",
    teamId: message.teamId,
    outcome: "ok",
    reason: `verdict:${verdict.verdict}`,
  });
  return { kind: "ack" };
}

async function safeDmNotice(
  deps: RunPrTriageDeps,
  chatId: number,
  text: string,
): Promise<void> {
  try {
    await deps.chatPublisher.post(chatId, null, fitTelegramLimit(text));
  } catch (err) {
    if (err instanceof PublishFailedError) {
      deps.logger.log({
        event: "pr-triage",
        outcome: "error",
        errorCode: "PublishFailedError",
        reason: err.failureClass,
      });
      return;
    }
    throw err;
  }
}
