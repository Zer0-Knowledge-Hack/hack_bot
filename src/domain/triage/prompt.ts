// Prompt construction and strict JSON output parsing for on-demand PR triage.

import { NO_AI_ATTRIBUTION_PROMPT_RULE, sanitizeReviewComment } from "./sanitizer";
import type { UserTriageMemoryContent } from "./memory";
import type { CiStatus } from "./pre-filter";

export type TriageModelVerdict = "approve" | "request_changes" | "review_locally";

export interface TriagePromptInput {
  repo: string;
  prNumber: number;
  title: string;
  body: string;
  headSha: string;
  ciState: CiStatus;
  totalChangedLines: number;
  changedFiles: ReadonlyArray<{
    filename: string;
    status: string;
    additions: number;
    deletions: number;
    patch?: string;
  }>;
  teamBaseline?: string;
  userMemory?: UserTriageMemoryContent;
}

export interface ParsedTriageOutput {
  verdict: TriageModelVerdict;
  summary: string;
  draftedComment: string;
}

const MAX_DIFF_CHARS = 18_000;
const MAX_BODY_CHARS = 2_000;
const VALID_VERDICTS = new Set<TriageModelVerdict>([
  "approve",
  "request_changes",
  "review_locally",
]);

function truncate(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n... [truncated]`;
}

export interface BuiltTriagePrompt {
  messages: Array<{ role: "system" | "user"; content: string }>;
  truncated: boolean;
}

export function buildPrTriageMessages(input: TriagePromptInput): BuiltTriagePrompt {
  const systemParts = [
    "You are assisting a software engineer with triaging a GitHub Pull Request.",
    "Return ONLY a single valid JSON object with no markdown prose outside it, using this exact schema:",
    '{ "verdict": "approve" | "request_changes" | "review_locally", "summary": string, "draftedComment": string }',
    "Guidelines:",
    "- Use `approve` only when the change is clear, safe, and has no blocking defects.",
    "- Use `request_changes` when there are concrete bugs, missing tests, or actionable issues, and write a concise, constructive `draftedComment`.",
    "- Use `review_locally` when the change needs deeper human inspection or local testing.",
    NO_AI_ATTRIBUTION_PROMPT_RULE,
  ];

  if (input.teamBaseline?.trim()) {
    systemParts.push(`\nTeam Baseline Review Criteria:\n${input.teamBaseline.trim()}`);
  }

  if (input.userMemory) {
    const memSections: string[] = [];
    if (input.userMemory.preferences.trim()) {
      memSections.push(`Preferences:\n${input.userMemory.preferences.trim()}`);
    }
    if (input.userMemory.criteria.trim()) {
      memSections.push(`Personal Review Criteria:\n${input.userMemory.criteria.trim()}`);
    }
    if (input.userMemory.skillMd.trim()) {
      memSections.push(`Custom Skill Instructions:\n${input.userMemory.skillMd.trim()}`);
    }
    if (memSections.length > 0) {
      systemParts.push(`\nReviewer Personal Context:\n${memSections.join("\n\n")}`);
    }
  }

  const fileBlocks: string[] = [];
  let usedChars = 0;
  let truncated = false;
  for (const file of input.changedFiles) {
    const header = `File: ${file.filename} (${file.status}, +${file.additions}/-${file.deletions})`;
    if (!file.patch && (file.additions > 0 || file.deletions > 0)) {
      truncated = true;
    }
    const patch = file.patch ? `\n${file.patch}` : "";
    const block = `${header}${patch}`;
    if (usedChars + block.length > MAX_DIFF_CHARS) {
      truncated = true;
      const remaining = Math.max(0, MAX_DIFF_CHARS - usedChars);
      if (remaining > header.length + 20) {
        fileBlocks.push(`${block.slice(0, remaining)}\n... [diff truncated]`);
      } else {
        fileBlocks.push(`${header} [patch omitted due to size]`);
      }
      usedChars = MAX_DIFF_CHARS;
    } else {
      fileBlocks.push(block);
      usedChars += block.length;
    }
  }

  const userContent = [
    `Repository: ${input.repo}`,
    `PR #${input.prNumber}: ${input.title}`,
    `Head SHA: ${input.headSha}`,
    `CI Status: ${input.ciState}`,
    `Total Changed Lines: ${input.totalChangedLines}`,
    input.body.trim() ? `Description:\n${truncate(input.body, MAX_BODY_CHARS)}` : "Description: (empty)",
    `\nChanged Files (${input.changedFiles.length}):\n${fileBlocks.join("\n\n")}`,
  ].join("\n");

  return {
    messages: [
      { role: "system", content: systemParts.join("\n") },
      { role: "user", content: userContent },
    ],
    truncated,
  };
}

const CODE_FENCE_RE = /^\s*```[A-Za-z]*\s*\n([\s\S]*?)\n?\s*```\s*$/;

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fenced = CODE_FENCE_RE.exec(trimmed);
  const candidate = fenced ? (fenced[1] ?? "") : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function parsePrTriageOutput(rawText: string): ParsedTriageOutput | null {
  const parsed = extractJsonObject(rawText);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  const verdict = obj.verdict;
  if (typeof verdict !== "string" || !VALID_VERDICTS.has(verdict as TriageModelVerdict)) {
    return null;
  }
  const rawSummary = typeof obj.summary === "string" ? obj.summary : "";
  const rawComment = typeof obj.draftedComment === "string"
    ? obj.draftedComment
    : typeof obj.drafted_comment === "string"
      ? obj.drafted_comment
      : "";

  const summary = sanitizeReviewComment(rawSummary);
  const draftedComment = sanitizeReviewComment(rawComment);
  if (!summary) return null;

  return {
    verdict: verdict as TriageModelVerdict,
    summary,
    draftedComment: draftedComment || summary,
  };
}
