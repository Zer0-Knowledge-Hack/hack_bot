// Deterministic pre-filter executed BEFORE any LLM call during PR triage.
// Pure domain logic: routes high-risk, oversized, draft, CI-failing/unreadable,
// or truncated-file-list PRs straight to `review_locally` without spending
// user Workers AI quota.

export const DEFAULT_MAX_CHANGED_LINES = 400;

export const DEFAULT_SENSITIVE_PATH_PATTERNS: readonly string[] = [
  "contracts/**",
  ".github/workflows/**",
  "migrations/**",
];

// Treats `/`, `.`, `_`, and `-` as token delimiters so filenames like
// `auth-service.ts`, `user-oauth.ts`, `user-github-oauth-repo.ts`, and
// `key-ring.ts` are matched reliably.
const SENSITIVE_SECURITY_SEGMENT =
  /(^|[/._-])(auth|authentication|authorization|security|crypto|cryptography|oauth|secrets?|cipher|key[-_]?ring|signatures?|jwt|rbac|permissions?)([/._-]|$)/i;

export type CiStatus = "passing" | "failing" | "pending" | "unknown" | "error";

export interface PrPreFilterInput {
  isDraft: boolean;
  ciState: CiStatus;
  totalChangedLines: number;
  changedPaths: readonly string[];
  filesTruncated?: boolean;
  extraSensitivePaths?: readonly string[];
  maxLines?: number;
}

export type PreFilterReason =
  | { kind: "draft" }
  | { kind: "ci_failing" }
  | { kind: "ci_unavailable" }
  | { kind: "files_truncated" }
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

function globToRegex(pattern: string): RegExp {
  let regexStr = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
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
  return new RegExp(regexStr);
}

// Matches simple glob patterns:
// - `dir/**` matches anything under `dir/`
// - `**/*.ext` matches at any depth
// - Patterns without `/` (e.g. `*.sol`, `Dockerfile`) match against BOTH the
//   full path and the basename so they work at any directory depth.
// - Exact path or directory prefix (trailing `/`)
export function matchesPathPattern(rawPath: string, rawPattern: string): boolean {
  const path = normalizePath(rawPath).toLowerCase();
  const pattern = normalizePath(rawPattern).toLowerCase();
  if (!path || !pattern) return false;

  if (pattern.endsWith("/")) {
    return path.startsWith(pattern);
  }
  if (!pattern.includes("*")) {
    if (!pattern.includes("/")) {
      const basename = path.slice(path.lastIndexOf("/") + 1);
      return path === pattern || basename === pattern || path.startsWith(`${pattern}/`);
    }
    return path === pattern || path.startsWith(`${pattern}/`);
  }

  const re = globToRegex(pattern);
  if (re.test(path)) return true;
  if (!pattern.includes("/")) {
    const basename = path.slice(path.lastIndexOf("/") + 1);
    return re.test(basename);
  }
  return false;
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
  } else if (input.ciState === "error") {
    reasons.push({ kind: "ci_unavailable" });
  }

  if (input.filesTruncated) {
    reasons.push({ kind: "files_truncated" });
  }

  if (input.totalChangedLines > maxLines) {
    reasons.push({
      kind: "lines_exceeded",
      totalLines: input.totalChangedLines,
      maxLines,
    });
  }

  const seenPaths = new Set<string>();
  for (const path of input.changedPaths) {
    const normalized = normalizePath(path);
    if (!normalized || seenPaths.has(normalized.toLowerCase())) continue;
    seenPaths.add(normalized.toLowerCase());
    const matchedPattern = findSensitiveMatch(normalized, extraPaths);
    if (matchedPattern !== null) {
      reasons.push({
        kind: "sensitive_path",
        path: normalized,
        matchedPattern,
      });
    }
  }

  if (reasons.length > 0) {
    return { route: "review_locally", reasons };
  }

  return { route: "ai_triage" };
}
