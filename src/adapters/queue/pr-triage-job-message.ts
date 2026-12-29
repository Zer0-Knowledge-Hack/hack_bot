import type { PrTriageJobMessage } from "../../domain/entities";
import { parseRepoFullName } from "../../domain/github";
import { asTeamId } from "../../domain/ids";

export type ParsedPrTriageJobMessage =
  | { kind: "ok"; message: PrTriageJobMessage }
  | { kind: "unsupported-version" }
  | { kind: "malformed" };

export function parsePrTriageJobMessage(body: unknown): ParsedPrTriageJobMessage {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { kind: "malformed" };
  }
  const raw = body as Record<string, unknown>;
  if (typeof raw.v === "number" && raw.v !== 1) {
    return { kind: "unsupported-version" };
  }
  if (
    raw.v !== 1 ||
    raw.kind !== "pr-triage" ||
    typeof raw.teamId !== "string" ||
    raw.teamId === "" ||
    typeof raw.repo !== "string" ||
    typeof raw.prNumber !== "number" ||
    !Number.isInteger(raw.prNumber) ||
    raw.prNumber <= 0 ||
    typeof raw.telegramUserId !== "number" ||
    !Number.isFinite(raw.telegramUserId) ||
    typeof raw.chatId !== "number" ||
    !Number.isFinite(raw.chatId)
  ) {
    return { kind: "malformed" };
  }
  const repo = parseRepoFullName(raw.repo);
  if (!repo) {
    return { kind: "malformed" };
  }
  return {
    kind: "ok",
    message: {
      v: 1,
      kind: "pr-triage",
      teamId: asTeamId(raw.teamId),
      repo,
      prNumber: raw.prNumber,
      telegramUserId: raw.telegramUserId,
      chatId: raw.chatId,
    },
  };
}
