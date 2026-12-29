// On-demand PR triage use case (Phase 3).
// Runs deterministic pre-filter BEFORE any LLM call, uses ONLY per-user
// Workers AI credentials (NEVER falls back to shared `env.AI`), applies
// No-AI-Attribution sanitization, persists the verdict bound to head_sha,
// and DMs the user with interactive actions.

import {
  GithubUnavailableError,
  PublishFailedError,
  UserAiQuotaExceededError,
  UserAiUnavailableError,
} from "../errors";
import type { JobOutcome, PrTriageJobMessage, PrTriageVerdict } from "../entities";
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

function formatPreFilterReason(reason: PreFilterReason): string {
  switch (reason.kind) {
    case "draft":
      return "- El PR está en borrador (draft).";
    case "ci_failing":
      return "- Los checks de CI están fallando.";
    case "lines_exceeded":
      return `- Supera el límite de ${reason.maxLines} líneas modificadas (${reason.totalLines} líneas).`;
    case "sensitive_path":
      return `- Toca ruta sensible (${reason.matchedPattern}): ${reason.path}`;
  }
}

function formatReviewLocallyMessage(
  repo: string,
  prNumber: number,
  title: string,
  url: string,
  reasons: readonly PreFilterReason[],
): string {
  return [
    `🔍 Revisar localmente: ${repo}#${prNumber}`,
    title,
    "",
    "Pre-filtro determinista activado (sin llamada a IA):",
    ...reasons.map(formatPreFilterReason),
    "",
    url,
  ].join("\n");
}

function formatVerdictMessage(
  verdict: PrTriageVerdict,
  title: string,
  url: string,
): string {
  const header =
    verdict.verdict === "approve"
      ? `✅ Sugerencia: Aprobar ${verdict.repo}#${verdict.prNumber}`
      : verdict.verdict === "request_changes"
        ? `✏️ Sugerencia: Solicitar cambios en ${verdict.repo}#${verdict.prNumber}`
        : `🔍 Sugerencia: Revisar localmente ${verdict.repo}#${verdict.prNumber}`;

  const lines = [
    header,
    title,
    `SHA: ${verdict.headSha.slice(0, 7)}`,
    "",
    `Resumen:\n${verdict.summary}`,
  ];

  if (verdict.verdict !== "review_locally" && verdict.draftedComment) {
    lines.push("", `Borrador de comentario:\n${verdict.draftedComment}`);
  }

  lines.push("", url);
  return lines.join("\n");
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
        `No pude leer el PR ${message.repo}#${message.prNumber} desde GitHub. Inténtalo de nuevo más tarde.`,
      );
      return { kind: "ack" };
    }
    throw err;
  }

  if (pr.state !== "open") {
    await safeDmNotice(
      deps,
      message.chatId,
      `El PR ${message.repo}#${message.prNumber} ya no está abierto.\n${pr.url}`,
    );
    return { kind: "ack" };
  }

  // Deterministic pre-filter BEFORE any LLM call or credential check.
  const repoRules = await deps.triageMemoryRepo.getRepoRules(message.teamId, message.repo);
  const preFilter = evaluatePrPreFilter({
    isDraft: pr.isDraft,
    ciState: pr.ciState,
    totalChangedLines: pr.totalChangedLines,
    changedPaths: pr.files.map((f) => f.filename),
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
      `Para analizar ${message.repo}#${message.prNumber} con IA necesitas conectar tu propia cuenta de Cloudflare Workers AI.\nUsa /ai connect en este chat privado para vincular tus credenciales.`,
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

  const promptMessages = buildPrTriageMessages({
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

  const modelsToTry = [primaryModel, fallbackModel].filter((m, idx, arr) => m && arr.indexOf(m) === idx);
  let parsed = null;
  let quotaExhausted = false;
  let authFailed = false;

  for (const modelId of modelsToTry) {
    try {
      const rawText = await deps.workersAiClient.runChat(
        credentials,
        modelId,
        promptMessages,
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
      `Tu cuota de Cloudflare Workers AI se agotó para analizar ${message.repo}#${message.prNumber}. Revísalo directamente:\n${pr.url}`,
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
    await safeDmNotice(
      deps,
      message.chatId,
      `Tus credenciales de Cloudflare Workers AI fueron rechazadas. Vuelve a vincularlas con /ai connect o desconéctalas con /ai disconnect.`,
    );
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
      `No pude generar un veredicto válido para ${message.repo}#${message.prNumber}. Revísalo directamente:\n${pr.url}`,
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
    summary: sanitizeReviewComment(parsed.summary),
    draftedComment: sanitizeReviewComment(parsed.draftedComment),
    pendingEdit: false,
    dmMessageId: null,
    expiresAt: now + PR_TRIAGE_VERDICT_TTL_MS,
    createdAt: now,
    updatedAt: now,
  };

  await deps.verdictRepo.create(verdict);

  const dmText = formatVerdictMessage(verdict, pr.title, pr.url);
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
    await deps.chatPublisher.post(chatId, null, text);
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
