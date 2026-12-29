// Deterministic pre-filter executed BEFORE any LLM call during PR triage.
// Pure domain logic: routes high-risk, oversized, draft, or CI-failing PRs
// straight to `review_locally` without spending user Workers AI quota.

export const DEFAULT_MAX_CHANGED_LINES = 400;

export const DEFAULT_SENSITIVE_PATH_PATTERNS: readonly string[] = [
  "contracts/**",
  ".github/workflows/**",
  "migrations/**",
];

const SENSITIVE_SECURITY_SEGMENT =
  /(^|\/)(auth|authentication|authorization|security|crypto|cryptography|oauth|secrets?|cipher|keyring|signatures?|jwt|rbac|permissions?)(\/|\.|$)/i;

export type CiStatus = "passing" | "failing" | "pending" | "unknown";

export interface PrPreFilterInput {
  isDraft: boolean;
  ciState: CiStatus;
  totalChangedLines: number;
  changedPaths: readonly string[];
  extraSensitivePaths?: readonly string[];
  maxLines?: number;
}

export type PreFilterReason =
  | { kind: "draft" }
  | { kind: "ci_failing" }
  | { kind: "lines_exceeded"; totalLines: number; maxLines: number }
  | { kind: "sensitive_path"; path: string; matchedPattern: string };

export type PrPreFilterDecision =
  | { route: "ai_triage" }
  | { route: "review_locally"; reasons: PreFilterReason[] };

function normalizePath(path: string): string {
  return path.trim().replace(/^\/+/, "").replace(/\\/g, "/");
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Matches simple glob patterns:
// - `dir/**` matches anything under `dir/`
// - `**/*.ext` or `*.ext` matches file extensions or segments
// - `*` matches within a single path segment
// - exact path or directory prefix (trailing `/`)
export function matchesPathPattern(rawPath: string, rawPattern: string): boolean {
  const path = normalizePath(rawPath).toLowerCase();
  const pattern = normalizePath(rawPattern).toLowerCase();
  if (!path || !pattern) return false;

  if (pattern.endsWith("/")) {
    return path.startsWith(pattern);
  }
  if (!pattern.includes("*")) {
    return path === pattern || path.startsWith(`${pattern}/`);
  }

  let regexStr = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        // `**/` matches zero or more path segments; trailing `**` matches anything.
        if (pattern[i + 2] === "/") {
          regexStr += "(?:.*/)?";
          i += 2;
        } else {
          regexStr += ".*";
          i += 1;
        }
      } else {
        regexStr += "[^/]*";
      }
    } else {
      regexStr += escapeRegex(ch);
    }
  }
  regexStr += "$";
  return new RegExp(regexStr).test(path);
}

function findSensitiveMatch(
  rawPath: string,
  extraPatterns: readonly string[],
): string | null {
  const normalized = normalizePath(rawPath);
  if (!normalized) return null;

  for (const pattern of DEFAULT_SENSITIVE_PATH_PATTERNS) {
    if (matchesPathPattern(normalized, pattern)) {
      return pattern;
    }
  }

  if (SENSITIVE_SECURITY_SEGMENT.test(normalized)) {
    return "auth/security/crypto";
  }

  for (const pattern of extraPatterns) {
    const trimmed = pattern.trim();
    if (!trimmed) continue;
    if (matchesPathPattern(normalized, trimmed)) {
      return trimmed;
    }
  }

  return null;
}

export function evaluatePrPreFilter(input: PrPreFilterInput): PrPreFilterDecision {
  const reasons: PreFilterReason[] = [];
  const maxLines = input.maxLines ?? DEFAULT_MAX_CHANGED_LINES;
  const extraPaths = input.extraSensitivePaths ?? [];

  if (input.isDraft) {
    reasons.push({ kind: "draft" });
  }

  if (input.ciState === "failing") {
    reasons.push({ kind: "ci_failing" });
  }

  if (input.totalChangedLines > maxLines) {
    reasons.push({
      kind: "lines_exceeded",
      totalLines: input.totalChangedLines,
      maxLines,
    });
  }

  for (const path of input.changedPaths) {
    const matchedPattern = findSensitiveMatch(path, extraPaths);
    if (matchedPattern !== null) {
      reasons.push({
        kind: "sensitive_path",
        path: normalizePath(path),
        matchedPattern,
      });
    }
  }

  if (reasons.length > 0) {
    return { route: "review_locally", reasons };
  }

  return { route: "ai_triage" };
}
