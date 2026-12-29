// User-signed GitHub PR review submission (Phase 3).
// - Requires a verified per-user GitHub OAuth connection (never a bot account,
//   never trusting plaintext `github_username`).
// - Re-fetches current PR `head_sha` from GitHub before posting; refuses if
//   `head_sha !== verdict.headSha` or if the verdict is voided/expired/submitted.
// - Always runs the comment through the No-AI-Attribution sanitizer before posting.

import {
  UnauthorizedError,
  UserGithubNotConnectedError,
  VerdictNotFoundError,
  VerdictStaleError,
} from "../errors";
import type {
  Clock,
  GithubUserReviewClient,
  PrTriageVerdictRepo,
  UserGithubOAuthRepo,
} from "../ports";
import { sanitizeReviewComment } from "../triage/sanitizer";

export type ReviewSubmissionEvent = "APPROVE" | "REQUEST_CHANGES";

export interface SubmitPrReviewInput {
  verdictId: string;
  telegramUserId: number;
  event: ReviewSubmissionEvent;
  overrideComment?: string;
}

export interface SubmitPrReviewDeps {
  verdictRepo: PrTriageVerdictRepo;
  userGithubOAuthRepo: UserGithubOAuthRepo;
  githubUserReviewClient: GithubUserReviewClient;
  clock: Clock;
}

export interface SubmitPrReviewResult {
  repo: string;
  prNumber: number;
  headSha: string;
  githubLogin: string;
  event: ReviewSubmissionEvent;
  body: string;
}

export async function submitPrReview(
  input: SubmitPrReviewInput,
  deps: SubmitPrReviewDeps,
): Promise<SubmitPrReviewResult> {
  const now = deps.clock.now();
  const verdict = await deps.verdictRepo.findById(input.verdictId);
  if (!verdict) {
    throw new VerdictNotFoundError("PR triage verdict not found");
  }

  if (verdict.telegramUserId !== input.telegramUserId) {
    throw new UnauthorizedError("Verdict belongs to another user");
  }

  if (verdict.status === "voided") {
    throw new VerdictStaleError("Verdict was voided by a newer commit", "voided");
  }
  if (verdict.status === "submitted") {
    throw new VerdictStaleError("Verdict was already submitted", "submitted");
  }
  if (verdict.status === "expired" || verdict.expiresAt <= now) {
    throw new VerdictStaleError("Verdict has expired", "expired");
  }

  // Verified per-user GitHub OAuth connection ONLY.
  const connection = await deps.userGithubOAuthRepo.getConnection(input.telegramUserId);
  if (!connection) {
    throw new UserGithubNotConnectedError();
  }

  // Re-fetch current PR head_sha from GitHub before posting.
  const currentHeadSha = await deps.githubUserReviewClient.getPullRequestHeadSha(
    connection.accessToken,
    verdict.repo,
    verdict.prNumber,
  );
  if (currentHeadSha !== verdict.headSha) {
    await deps.verdictRepo.markVoided(verdict.id, now);
    throw new VerdictStaleError(
      "PR head_sha changed since triage verdict was created",
      "sha-mismatch",
    );
  }

  const rawBody = input.overrideComment ?? verdict.draftedComment;
  const sanitizedBody = sanitizeReviewComment(rawBody);

  await deps.githubUserReviewClient.submitReview(connection.accessToken, {
    repo: verdict.repo,
    prNumber: verdict.prNumber,
    commitId: verdict.headSha,
    event: input.event,
    body: sanitizedBody,
  });

  await deps.verdictRepo.markSubmitted(verdict.id, input.telegramUserId, now);

  return {
    repo: verdict.repo,
    prNumber: verdict.prNumber,
    headSha: verdict.headSha,
    githubLogin: connection.githubLogin,
    event: input.event,
    body: sanitizedBody,
  };
}
