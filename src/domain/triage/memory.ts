// Pure helpers for explicit per-user triage memory/skills and per-repo rules.
// Hard cap: 8192 UTF-8 bytes per user across preferences + criteria + skill_md.

import { MemoryLimitExceededError } from "../errors";

export const USER_TRIAGE_MEMORY_MAX_BYTES = 8 * 1024; // 8192 bytes
export const TEAM_BASELINE_MAX_BYTES = 4 * 1024;
export const MAX_EXTRA_SENSITIVE_PATHS = 50;

export interface UserTriageMemoryContent {
  preferences: string;
  criteria: string;
  skillMd: string;
}

const encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

export function totalUserMemoryBytes(memory: UserTriageMemoryContent): number {
  return (
    utf8ByteLength(memory.preferences) +
    utf8ByteLength(memory.criteria) +
    utf8ByteLength(memory.skillMd)
  );
}

export function assertUserMemoryWithinLimit(memory: UserTriageMemoryContent): number {
  const bytes = totalUserMemoryBytes(memory);
  if (bytes > USER_TRIAGE_MEMORY_MAX_BYTES) {
    throw new MemoryLimitExceededError(
      `User triage memory exceeds ${USER_TRIAGE_MEMORY_MAX_BYTES} bytes`,
      bytes,
      USER_TRIAGE_MEMORY_MAX_BYTES,
    );
  }
  return bytes;
}

export function assertTeamBaselineWithinLimit(criteria: string): number {
  const bytes = utf8ByteLength(criteria);
  if (bytes > TEAM_BASELINE_MAX_BYTES) {
    throw new MemoryLimitExceededError(
      `Team baseline exceeds ${TEAM_BASELINE_MAX_BYTES} bytes`,
      bytes,
      TEAM_BASELINE_MAX_BYTES,
    );
  }
  return bytes;
}

export function normalizeExtraSensitivePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    const cleaned = raw.trim().replace(/^\/+/, "").replace(/\\/g, "/");
    if (!cleaned || seen.has(cleaned.toLowerCase())) continue;
    seen.add(cleaned.toLowerCase());
    out.push(cleaned);
    if (out.length >= MAX_EXTRA_SENSITIVE_PATHS) break;
  }
  return out;
}
