import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Update } from "grammy/types";
import { createSafeLogger } from "./adapters/log/safe-logger";
import { mapGithubEvent } from "./adapters/github/event-mapper";
import { verifyGithubSignature } from "./adapters/github/signature";
import { timingSafeCompare } from "./adapters/crypto/timing-safe-compare";
import { parseAnalysisJobMessage } from "./adapters/queue/analysis-job-message";
import { parsePrTriageJobMessage } from "./adapters/queue/pr-triage-job-message";
import {
  buildBot,
  buildClickUp,
  buildClickUpNotifier,
  buildDailyDigest,
  buildGithubReviewNotifier,
  buildGithubRouter,
  buildHackathonConsumer,
  buildPrTriageConsumer,
  buildStaleReviewReminder,
  buildUserAiOnboarding,
  buildUserGithubAccounts,
} from "./composition";
import { isClickUpSignature, parseClickUpEvent, verifyClickUpSignature } from "./adapters/clickup/webhook";
import { announceTrackerEvent } from "./domain/usecases/announce-tracker-event";
import { aiConnectFormPage, aiConnectResultPage } from "./adapters/http/ai-connect-page";
import { clickupCallbackPage } from "./adapters/http/clickup-callback-page";
import { githubCallbackPage } from "./adapters/http/github-callback-page";
import { ConfigError } from "./config-error";
import type { Logger } from "./domain/ports";
import {
  runHackathonJob,
  TRANSIENT_RETRY_DELAY_S,
  type RunHackathonJobDeps,
} from "./domain/usecases/run-hackathon-job";
import {
  PR_TRIAGE_RETRY_DELAY_S,
  runPrTriage,
  type RunPrTriageDeps,
} from "./domain/usecases/run-pr-triage";
import {
  notifyPendingReviews,
  remindStaleReviews,
  type RemindStaleReviewsDeps,
} from "./domain/usecases/notify-pending-reviews";
import { runDailyDigest, type RunDailyDigestDeps } from "./domain/usecases/run-daily-digest";
import { routeGithubEvent } from "./domain/usecases/route-github-event";
import type { Env } from "./env";

export type { Env } from "./env";

export const app = new Hono<{ Bindings: Env }>();
const logger = createSafeLogger();

app.get("/health", (c) => c.json({ status: "ok" }));

// One-time HTTPS onboarding form for per-user Cloudflare Workers AI credentials.
// Account ID and API token NEVER traverse Telegram servers and are NEVER logged.
app.get("/ai/connect", async (c) => {
  try {
    const onboarding = buildUserAiOnboarding(c.env);
    if (!onboarding) return c.notFound();
    const token = new URL(c.req.url).searchParams.get("token") ?? "";
    const valid = await onboarding.validateToken(token);
    if (!valid) {
      return aiConnectResultPage(
        400,
        "Enlace inválido o expirado",
        "Este enlace expiró o ya fue utilizado. Ejecuta /ai connect en el chat privado con el bot para generar uno nuevo.",
      );
    }
    return aiConnectFormPage(token);
  } catch (err) {
    logger.log({
      event: "ai-connect-form",
      outcome: "error",
      errorCode: err instanceof Error ? err.name : "UnknownError",
    });
    return aiConnectResultPage(500, "Error interno", "No se pudo cargar el formulario.");
  }
});

const aiConnectBodyLimit = bodyLimit({
  maxSize: 16 * 1024,
  onError: (c) => c.text("Payload Too Large", 413),
});

app.post("/ai/connect", aiConnectBodyLimit, async (c) => {
  try {
    const onboarding = buildUserAiOnboarding(c.env);
    if (!onboarding) return c.notFound();
    const form = await c.req.parseBody();
    const token = typeof form.token === "string" ? form.token : "";
    const accountId = typeof form.account_id === "string" ? form.account_id : "";
    const apiToken = typeof form.api_token === "string" ? form.api_token : "";

    const result = await onboarding.submitCredentials({ token, accountId, apiToken });
    if (result.kind === "invalid-token") {
      logger.log({ event: "ai-connect-submit", outcome: "refused", reason: "invalid-token" });
      return aiConnectResultPage(
        400,
        "Enlace inválido o expirado",
        "El enlace expiró o ya fue utilizado. Ejecuta /ai connect en el chat privado para generar uno nuevo.",
      );
    }
    if (result.kind === "invalid-input") {
      logger.log({ event: "ai-connect-submit", outcome: "refused", reason: result.reason });
      return aiConnectResultPage(
        400,
        "Credenciales con formato inválido",
        "Verifica que el Account ID tenga 32 caracteres hexadecimales y el API Token sea válido.",
      );
    }
    logger.log({ event: "ai-connect-submit", outcome: "ok" });
    return aiConnectResultPage(
      200,
      "Workers AI conectado",
      "Tus credenciales se guardaron cifradas. Ya puedes cerrar esta pestaña y volver a Telegram.",
    );
  } catch (err) {
    logger.log({
      event: "ai-connect-submit",
      outcome: "error",
      errorCode: err instanceof Error ? err.name : "UnknownError",
    });
    return aiConnectResultPage(500, "Error interno", "No se pudieron guardar las credenciales.");
  }
});

// Per-user GitHub OAuth callback for user-signed PR review submission.
app.get("/github/callback", async (c) => {
  try {
    const accounts = buildUserGithubAccounts(c.env);
    if (!accounts) return c.notFound();
    const result = await accounts.completeCallback(new URL(c.req.url).searchParams);
    return githubCallbackPage(result);
  } catch (err) {
    logger.log({
      event: "github-oauth-callback",
      outcome: "error",
      errorCode: err instanceof Error ? err.name : "UnknownError",
    });
    return githubCallbackPage(null);
  }
});

// Where the ClickUp login sends the browser back. The query carries a one-time
// code and state, so only the error name is logged.
app.get("/clickup/callback", async (c) => {
  try {
    const clickUp = buildClickUp(c.env);
    if (!clickUp) return c.notFound();
    const result = await clickUp.accounts.completeCallback(new URL(c.req.url).searchParams);
    return clickupCallbackPage(result);
  } catch (err) {
    logger.log({
      event: "clickup-callback",
      outcome: "error",
      errorCode: err instanceof Error ? err.name : "UnknownError",
    });
    return clickupCallbackPage(null);
  }
});

// ClickUp events (issue #65). Each webhook has its own secret, so the webhook
// id is read from the still-untrusted body to choose it; nothing else is used
// until the signature over the raw body matches. No payload field is logged.
// The route is public and reads the body before it can check the signature. The
// limit leaves room for a long comment, which ClickUp sends twice over.
const clickUpBodyLimit = bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.text("Payload Too Large", 413) });

app.post("/clickup/webhook", clickUpBodyLimit, async (c) => {
  const log = (outcome: "ok" | "error", extra: { reason?: string; errorCode?: string } = {}) =>
    logger.log({ event: "clickup-webhook", outcome, ...extra });
  try {
    const clickUp = buildClickUp(c.env);
    if (!clickUp) return c.notFound();
    const signature = c.req.header("X-Signature");
    if (!isClickUpSignature(signature)) return c.text("Unauthorized", 401);

    const rawBody = await c.req.arrayBuffer();
    let event: ReturnType<typeof parseClickUpEvent> = null;
    try {
      event = parseClickUpEvent(JSON.parse(new TextDecoder().decode(rawBody)));
    } catch {
      // Not JSON: there is no webhook to check it against.
    }
    if (!event) return c.text("Unauthorized", 401);

    const webhook = await clickUp.webhooks.repo.findByWebhookId(event.webhookId);
    const secret = webhook && (await clickUp.webhooks.repo.readSecret(webhook));
    if (!webhook || !secret || !(await verifyClickUpSignature(rawBody, signature, secret))) {
      return c.text("Unauthorized", 401);
    }

    const keepAlive = (task: Promise<unknown>) => {
      // Hono throws where there is no execution context, as in a direct request.
      try {
        c.executionCtx.waitUntil(task);
      } catch {}
    };
    const result = await announceTrackerEvent(webhook, event, buildClickUpNotifier(c.env, clickUp, keepAlive));
    if (result.kind === "retry") {
      log("error", { errorCode: "TrackerUnavailable", reason: "retry" });
      return c.text("Service Unavailable", 503);
    }
    if (result.kind === "send-failed") {
      log("error", { errorCode: "AlertSendFailed", reason: result.failureClass });
    } else if (result.kind === "ignored") {
      log("ok", { reason: `ignored:${result.reason}` });
    }
    return c.text("ok", 200);
  } catch (err) {
    log("error", {
      errorCode: err instanceof Error ? err.name : "UnknownError",
      ...(err instanceof ConfigError ? { reason: err.message } : {}),
    });
    return c.text("Internal Server Error", 500);
  }
});

app.post("/telegram/webhook", async (c) => {
  const provided = c.req.header("X-Telegram-Bot-Api-Secret-Token");
  // design.md "Webhook auth": constant-time comparison, length checked
  // first, before the body is ever parsed (READ-001: shared with the
  // GitHub route's signature check via timingSafeCompare).
  if (!provided || !timingSafeCompare(provided, c.env.WEBHOOK_SECRET)) {
    return c.text("Unauthorized", 401);
  }

  let bot: ReturnType<typeof buildBot>;
  try {
    bot = buildBot(c.env);
  } catch (err) {
    // Fail closed on a broken PII_KEYRING (or any other composition
    // failure) — never log the secret. Only a ConfigError's message is
    // logged (as `reason`), because it is a fixed, non-sensitive string by
    // contract (src/config-error.ts); any other error's message may echo
    // input, so only its name is logged.
    logger.log({
      event: "composition",
      outcome: "error",
      errorCode: err instanceof Error ? err.name : "UnknownError",
      ...(err instanceof ConfigError ? { reason: err.message } : {}),
    });
    return c.text("Internal Server Error", 500);
  }

  // Webhook response policy (RES-001 / RES-002 — single error boundary for
  // the whole route):
  // - Handled user-facing errors (not admin, already exists, unauthorized,
  //   not a member, etc.) are caught INSIDE each command handler
  //   (commands.ts), which replies to the user and lets this function
  //   return the normal 200 below — the update was processed, redelivery
  //   adds nothing.
  // - An unparseable/malformed request body can never be fixed by Telegram
  //   redelivering the exact same bytes, so it is logged and answered 200.
  // - Anything else that escapes a command handler (a rethrown unexpected
  //   error — see commands.ts) is treated as an unexpected/transient
  //   infrastructure failure (e.g. D1). It is logged and answered 500 so
  //   Telegram's own retry acts as recovery. Never reply with internal
  //   error details to the user.
  let update: unknown;
  try {
    update = await c.req.json();
  } catch (err) {
    logger.log({
      event: "webhook",
      outcome: "error",
      errorCode: err instanceof Error ? err.name : "UnknownError",
    });
    return c.text("ok", 200);
  }
  // Valid JSON that is not an object (e.g. `null`) makes grammY throw a
  // TypeError, which would otherwise be answered 500 and retried forever.
  if (typeof update !== "object" || update === null || Array.isArray(update)) {
    logger.log({ event: "webhook", outcome: "error", errorCode: "MalformedUpdate" });
    return c.text("ok", 200);
  }

  try {
    await bot.handleUpdate(update as Update);
  } catch (err) {
    logger.log({
      event: "webhook",
      outcome: "error",
      errorCode: err instanceof Error ? err.name : "UnknownError",
    });
    return c.text("Internal Server Error", 500);
  }
  return c.text("ok");
});

// design.md "GitHub route status policy": HMAC-verify the raw body, map
// the payload to an allowlisted domain event (or drop it as unsupported),
// then route it to the linked team's forum topic through the composition
// root (buildGithubRouter). No payload field is ever logged.
app.post("/github/webhook", async (c) => {
  // RES-001, corrected: an unreadable raw body is a transient, transport-
  // level failure (e.g. a broken/aborted request stream) on a request that
  // was never authenticated — it is NOT the "redelivering the same bytes
  // can never succeed" case (that rationale applies to malformed content
  // that WAS fully read, like the JSON.parse/non-object branches below).
  // design.md's status policy treats transient/unexpected failures as 500,
  // so the delivery shows as failed in GitHub and can be redelivered.
  let rawBody: ArrayBuffer;
  try {
    rawBody = await c.req.arrayBuffer();
  } catch (err) {
    logger.log({
      event: "github-webhook",
      outcome: "error",
      errorCode: err instanceof Error ? err.name : "UnknownError",
    });
    return c.text("Internal Server Error", 500);
  }
  const signatureHeader = c.req.header("X-Hub-Signature-256");

  let verified: boolean;
  try {
    verified = await verifyGithubSignature(rawBody, signatureHeader, c.env.GITHUB_WEBHOOK_SECRET);
  } catch (err) {
    // GITHUB_WEBHOOK_SECRET unset/empty (design.md: 500, logged as a
    // ConfigError reason — never a silent accept, never a crash).
    logger.log({
      event: "github-webhook",
      outcome: "error",
      errorCode: err instanceof Error ? err.name : "UnknownError",
      ...(err instanceof ConfigError ? { reason: err.message } : {}),
    });
    return c.text("Internal Server Error", 500);
  }
  if (!verified) {
    return c.text("Unauthorized", 401);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(rawBody));
  } catch (err) {
    logger.log({
      event: "github-webhook",
      outcome: "error",
      errorCode: err instanceof Error ? err.name : "UnknownError",
    });
    return c.text("ok", 200);
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    logger.log({ event: "github-webhook", outcome: "error", errorCode: "MalformedPayload" });
    return c.text("ok", 200);
  }

  const githubEventType = c.req.header("X-GitHub-Event") ?? "";
  if (githubEventType === "ping") {
    return c.text("ok", 200);
  }

  // The mapper (adapters/github/event-mapper.ts) is the only place that
  // reads the raw payload shape (design.md "Event filtering"). `null`
  // covers every unsupported event type or action (spec: "Unsupported
  // Event or Action Ignored") — 200, logged, no payload field in `reason`.
  const event = mapGithubEvent(githubEventType, payload);
  if (!event) {
    logger.log({ event: "github-webhook", outcome: "ok", reason: "ignored:unsupported-event" });
    return c.text("ok", 200);
  }

  let result: Awaited<ReturnType<typeof routeGithubEvent>>;
  try {
    const routerDeps = buildGithubRouter(c.env);
    const shouldTrackReviews =
      event.kind === "pull_request" || event.kind === "pull_request_review";
    result = await routeGithubEvent(event, {
      ...routerDeps,
      ...(shouldTrackReviews
        ? {
            beforeTopicAlert: async (teamId) => {
              const reviewResult = await notifyPendingReviews(
                teamId,
                event,
                buildGithubReviewNotifier(c.env),
              );
              if (reviewResult.kind === "send-failed") {
                logger.log({
                  event: "github-review-dm",
                  teamId,
                  outcome: "error",
                  errorCode: "PublishFailed",
                  reason: reviewResult.failureClass,
                });
              }
            },
          }
        : {}),
    });
  } catch (err) {
    // Unexpected failure (e.g. D1) — design.md "GitHub route status
    // policy": 500, logged by error name only, so the delivery stays
    // visible in GitHub for a manual redeliver.
    logger.log({
      event: "github-webhook",
      outcome: "error",
      errorCode: err instanceof Error ? err.name : "UnknownError",
    });
    return c.text("Internal Server Error", 500);
  }

  if (result.kind === "ignored") {
    // `reason` is one of a fixed, non-sensitive set ("unclaimed-org",
    // "unlinked-repo") — never a repo name or any payload field.
    logger.log({ event: "github-webhook", outcome: "ok", reason: `ignored:${result.reason}` });
    return c.text("ok", 200);
  }
  if (result.kind === "send-failed") {
    // Telegram delivery failure (e.g. the topic was deleted, a rate limit,
    // or Telegram being unavailable) is a permanent-for-this-request
    // failure, not an infrastructure one — 2xx, no retry (design.md
    // "GitHub route status policy", spec: "Delivery Failure Is Logged and
    // Acknowledged"). `reason` is AlertSendFailedError's fixed,
    // non-sensitive classification (PR4 correction RES-001) — never
    // Telegram's error description, the chat id, or the token.
    logger.log({
      event: "github-webhook",
      outcome: "error",
      errorCode: "AlertSendFailed",
      reason: result.failureClass,
    });
  }

  return c.text("ok", 200);
});

// Structural subsets of the Workers Queue `MessageBatch` / `Message`: the
// handler only needs each message's body, delivery counter, ack and retry.
export interface QueueMessageLike {
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface QueueBatchLike {
  readonly queue?: string;
  readonly messages: readonly QueueMessageLike[];
}

type BuildConsumerDeps = (env: Env) => RunHackathonJobDeps;
type BuildPrTriageDeps = (env: Env) => RunPrTriageDeps;

// design.md "Consumer (`queue()` handler)": shape-validates each body,
// dispatches `pr-triage` batches to `runPrTriage` and `hackathon-analysis`
// batches to `runHackathonJob`, and maps each `JobOutcome` to `ack()`/`retry()`.
// Never throws.
export function createQueueHandler(
  buildDeps: BuildConsumerDeps,
  handlerLogger: Logger = logger,
  buildPrTriageDeps?: BuildPrTriageDeps,
) {
  return async (batch: QueueBatchLike, env: Env): Promise<void> => {
    if (batch.queue === "pr-triage" && buildPrTriageDeps) {
      for (const msg of batch.messages) {
        await handlePrTriageMessage(msg, env, buildPrTriageDeps, handlerLogger);
      }
      return;
    }
    for (const msg of batch.messages) {
      await handleMessage(msg, env, buildDeps, handlerLogger);
    }
  };
}

async function handlePrTriageMessage(
  msg: QueueMessageLike,
  env: Env,
  buildDeps: BuildPrTriageDeps,
  log: Logger,
): Promise<void> {
  const parsed = parsePrTriageJobMessage(msg.body);
  if (parsed.kind !== "ok") {
    log.log({
      event: "pr-triage-consumer",
      outcome: "error",
      reason: parsed.kind === "malformed" ? "malformed-message" : "unsupported-version",
    });
    msg.ack();
    return;
  }

  try {
    const deps = buildDeps(env);
    const outcome = await runPrTriage(parsed.message, msg.attempts, deps);
    if (outcome.kind === "ack") {
      msg.ack();
    } else {
      msg.retry({ delaySeconds: outcome.delaySeconds });
    }
  } catch (err) {
    log.log({
      event: "pr-triage-consumer",
      teamId: parsed.message.teamId,
      outcome: "error",
      errorCode: err instanceof Error ? err.name : "UnknownError",
      ...(err instanceof ConfigError ? { reason: err.message } : {}),
    });
    msg.retry({ delaySeconds: PR_TRIAGE_RETRY_DELAY_S });
  }
}

async function handleMessage(
  msg: QueueMessageLike,
  env: Env,
  buildDeps: BuildConsumerDeps,
  log: Logger,
): Promise<void> {
  const parsed = parseAnalysisJobMessage(msg.body);
  if (parsed.kind !== "ok") {
    log.log({
      event: "hackathon-consumer",
      outcome: "error",
      reason: parsed.kind === "malformed" ? "malformed-message" : "unsupported-version",
    });
    msg.ack();
    return;
  }

  try {
    const deps = buildDeps(env);
    const outcome = await runHackathonJob(parsed.message, msg.attempts, deps);
    if (outcome.kind === "ack") {
      msg.ack();
    } else {
      msg.retry({ delaySeconds: outcome.delaySeconds });
    }
  } catch (err) {
    // Only the error name is logged; a ConfigError's message is a fixed,
    // non-sensitive string by contract (src/config-error.ts).
    log.log({
      event: "hackathon-consumer",
      teamId: parsed.message.teamId,
      outcome: "error",
      errorCode: err instanceof Error ? err.name : "UnknownError",
      ...(err instanceof ConfigError ? { reason: err.message } : {}),
    });
    // An unexpected failure (use-case throw or composition failure) is a
    // transient infrastructure problem: same cadence as the use case's own
    // transient retry (R2-001).
    msg.retry({ delaySeconds: TRANSIENT_RETRY_DELAY_S });
  }
}

export interface ScheduledControllerLike {
  readonly scheduledTime: number;
  readonly cron?: string;
}

type BuildDailyDigestDeps = (env: Env) => RunDailyDigestDeps;
type BuildStaleReminderDeps = (env: Env) => RemindStaleReviewsDeps;

// Hourly UTC cron entrypoint for personal daily DM digests and stale PR review
// reminders. Both jobs run independently so a failure in one never blocks the
// other. Never throws: unexpected errors are logged by error name (and
// ConfigError fixed reason) so Cloudflare Workers does not drop observability.
export function createScheduledHandler(
  buildDigestDeps: BuildDailyDigestDeps,
  handlerLogger: Logger = logger,
  buildStaleReminderDeps?: BuildStaleReminderDeps,
) {
  return async (
    controller: ScheduledControllerLike,
    env: Env,
  ): Promise<void> => {
    try {
      const deps = buildDigestDeps(env);
      const summary = await runDailyDigest(
        { nowMs: controller.scheduledTime },
        deps,
      );
      handlerLogger.log({
        event: "daily-digest-cron",
        outcome: summary.failed > 0 && summary.sent === 0 ? "error" : "ok",
      });
    } catch (err) {
      handlerLogger.log({
        event: "daily-digest-cron",
        outcome: "error",
        errorCode: err instanceof Error ? err.name : "UnknownError",
        ...(err instanceof ConfigError ? { reason: err.message } : {}),
      });
    }

    if (buildStaleReminderDeps) {
      try {
        const result = await remindStaleReviews(buildStaleReminderDeps(env));
        handlerLogger.log({
          event: "stale-review-reminder",
          outcome: result.failed > 0 ? "error" : "ok",
          reason: `sent:${result.sent},failed:${result.failed},skipped:${result.skippedUnmapped}`,
        });
      } catch (err) {
        handlerLogger.log({
          event: "stale-review-reminder",
          outcome: "error",
          errorCode: err instanceof Error ? err.name : "UnknownError",
          ...(err instanceof ConfigError ? { reason: err.message } : {}),
        });
      }
    }
  };
}

export default {
  fetch: app.fetch,
  queue: createQueueHandler(
    (env) => buildHackathonConsumer(env),
    logger,
    (env) => buildPrTriageConsumer(env),
  ),
  scheduled: createScheduledHandler(
    (env) => buildDailyDigest(env),
    logger,
    (env) => buildStaleReviewReminder(env),
  ),
};
