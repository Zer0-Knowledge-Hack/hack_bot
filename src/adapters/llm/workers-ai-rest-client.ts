// Per-user Cloudflare Workers AI REST client (Phase 3).
// Calls `POST https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/run/{modelId}`
// with the individual user's decrypted Account ID and API token.
//
// CRITICAL INVARIANT: NEVER falls back to `env.AI`. Never logs Account ID or API token.

import {
  UserAiQuotaExceededError,
  UserAiUnavailableError,
} from "../../domain/errors";
import type {
  PerUserWorkersAiClient,
  UserAiCredentials,
} from "../../domain/ports";

const DEFAULT_API_BASE = "https://api.cloudflare.com/client/v4";
const GLM_MODEL_PREFIX = "@cf/zai-org/glm-";
const MAX_TOKENS = 2000;
const TEMPERATURE = 0;

// Transient model capacity errors (Cloudflare 3040, often returned with HTTP 429)
// must stay `UserAiUnavailableError` so the caller can try the fallback model.
const CAPACITY_ERROR_PATTERN = /\b3040\b|capacity\s+temporarily\s+exceeded/i;
// True per-user daily quota / rate-limit errors map to `UserAiQuotaExceededError`.
const QUOTA_PATTERN = /quota|rate.?limit|daily free allocation|\b3036\b/i;

export interface WorkersAiRestClientOptions {
  fetch: typeof fetch;
  apiBaseUrl?: string;
}

function modelInputOverrides(modelId: string): Record<string, unknown> {
  return modelId.startsWith(GLM_MODEL_PREFIX)
    ? { chat_template_kwargs: { enable_thinking: false } }
    : {};
}

function extractErrorMessages(body: unknown): string {
  if (typeof body === "string") return body;
  if (body === null || typeof body !== "object") return "";
  const errors = (body as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return "";
  return errors
    .map((e) => {
      if (e === null || typeof e !== "object") return "";
      const obj = e as { code?: unknown; message?: unknown };
      return `${obj.code ?? ""} ${obj.message ?? ""}`;
    })
    .join(" ");
}

function extractTextFromResult(result: unknown): string | null {
  if (typeof result === "string") return result;
  if (result === null || typeof result !== "object") return null;

  if ("choices" in result) {
    const choices = (result as { choices?: unknown }).choices;
    const first = Array.isArray(choices) ? choices[0] : undefined;
    const message =
      first !== null && typeof first === "object"
        ? (first as { message?: unknown }).message
        : undefined;
    const content =
      message !== null && typeof message === "object"
        ? (message as { content?: unknown }).content
        : undefined;
    if (typeof content === "string") return content;
  }

  if ("response" in result) {
    const response = (result as { response?: unknown }).response;
    if (typeof response === "string") return response;
    if (response !== null && typeof response === "object") {
      return JSON.stringify(response);
    }
  }

  return null;
}

export function createWorkersAiRestClient(
  options: WorkersAiRestClientOptions,
): PerUserWorkersAiClient {
  const apiBase = (options.apiBaseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, "");

  return {
    async runChat(
      credentials: UserAiCredentials,
      modelId: string,
      messages: ReadonlyArray<{ role: "system" | "user"; content: string }>,
      signal: AbortSignal,
    ): Promise<string> {
      const accountId = credentials.accountId.trim();
      const apiToken = credentials.apiToken.trim();
      if (!accountId || !apiToken) {
        throw new UserAiUnavailableError("Missing user Workers AI credentials", "auth-failed");
      }

      if (signal.aborted) {
        throw new UserAiUnavailableError("Workers AI request timed out", "timeout");
      }

      const url = `${apiBase}/accounts/${encodeURIComponent(accountId)}/ai/run/${modelId}`;
      const payload = {
        messages,
        temperature: TEMPERATURE,
        max_tokens: MAX_TOKENS,
        ...modelInputOverrides(modelId),
      };

      let response: Response;
      try {
        response = await options.fetch(url, {
          method: "POST",
          signal,
          headers: {
            Authorization: `Bearer ${apiToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        });
      } catch {
        if (signal.aborted) {
          throw new UserAiUnavailableError("Workers AI request timed out", "timeout");
        }
        throw new UserAiUnavailableError("Workers AI network error", "network");
      }

      if (response.status === 401 || response.status === 403) {
        throw new UserAiUnavailableError("Workers AI authentication failed", "auth-failed");
      }

      // Read body BEFORE classifying HTTP 429 so transient capacity error 3040
      // (which Cloudflare returns as HTTP 429) triggers fallback instead of
      // aborting as user quota exhausted.
      let rawText = "";
      try {
        rawText = await response.text();
      } catch {
        if (response.status === 429) {
          throw new UserAiQuotaExceededError();
        }
        throw new UserAiUnavailableError("Failed reading Workers AI response", "bad-response");
      }

      let body: unknown = null;
      let parsedJson = false;
      try {
        body = JSON.parse(rawText);
        parsedJson = true;
      } catch {
        // Non-JSON error body handled below.
      }

      const errText = parsedJson ? extractErrorMessages(body) : rawText;
      if (CAPACITY_ERROR_PATTERN.test(errText)) {
        throw new UserAiUnavailableError("Workers AI capacity temporarily exceeded", "http-error");
      }
      if (response.status === 429 || QUOTA_PATTERN.test(errText)) {
        throw new UserAiQuotaExceededError();
      }

      if (!parsedJson) {
        throw new UserAiUnavailableError("Invalid Workers AI JSON response", "bad-response");
      }

      if (!response.ok) {
        throw new UserAiUnavailableError("Workers AI HTTP error", "http-error");
      }

      const envelope = body as { success?: unknown; result?: unknown };
      if (envelope.success === false) {
        throw new UserAiUnavailableError("Workers AI returned unsuccessful envelope", "http-error");
      }

      const target = "result" in envelope ? envelope.result : body;
      const text = extractTextFromResult(target);
      if (text === null) {
        throw new UserAiUnavailableError("Workers AI returned empty content", "bad-response");
      }

      return text;
    },
  };
}
