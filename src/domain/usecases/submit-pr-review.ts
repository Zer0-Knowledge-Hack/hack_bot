// User-signed GitHub PR review submission (Phase 3).
// - Requires a verified per-user GitHub OAuth connection (never a bot account,
//   never trusting plaintext `github_username`).
// - Verifies `event` matches `verdict.verdict` (rejects forged callbacks or
//   `review_locally` verdicts).
// - Atomically claims `active` -> `submitting` before posting to GitHub so
//   double taps or webhook redeliveries cannot post duplicate reviews.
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
  getValidAccessToken?: (
    telegramUserId: number,
  ) => Promise<{ githubLogin: string; accessToken: string } | null>;
}

export interface SubmitPrReviewResult {
  repo: string;
  prNumber: number;
  headSha: string;
  githubLogin: string;
  event: ReviewSubmissionEvent;
  body: string;
}

function eventMatchesVerdict(
  event: ReviewSubmissionEvent,
  verdictKind: "approve" | "request_changes" | "review_locally",
): boolean {
  return (
    (event === "APPROVE" && verdictKind === "approve") ||
    (event === "REQUEST_CHANGES" && verdictKind === "request_changes")
  );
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

  if (!eventMatchesVerdict(input.event, verdict.verdict)) {
    throw new UnauthorizedError("Review event does not match triage verdict");
  }

  if (verdict.status === "voided") {
    throw new VerdictStaleError("Verdict was voided by a newer commit", "voided");
  }
  if (verdict.status === "submitted" || verdict.status === "submitting") {
    throw new VerdictStaleError("Verdict was already submitted", "submitted");
  }
  if (verdict.status === "expired" || verdict.expiresAt <= now) {
    throw new VerdictStaleError("Verdict has expired", "expired");
  }

  // Verified per-user GitHub OAuth connection ONLY (refreshes expiring tokens when wired).
  const connection = deps.getValidAccessToken
    ? await deps.getValidAccessToken(input.telegramUserId)
    : await deps.userGithubOAuthRepo.getConnection(input.telegramUserId);
  if (!connection) {
    throw new UserGithubNotConnectedError();
  }

  // Atomic CAS claim (`active` -> `submitting`) prevents double-tap / redelivery duplicates.
  const claimed = await deps.verdictRepo.claimSubmitting(
    verdict.id,
    input.telegramUserId,
    now,
  );
  if (!claimed) {
    throw new VerdictStaleError("Verdict is no longer active", "submitted");
  }

  let postedToGithub = false;
  try {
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
    postedToGithub = true;

    await deps.verdictRepo.markSubmitted(verdict.id, input.telegramUserId, now);

    return {
      repo: verdict.repo,
      prNumber: verdict.prNumber,
      headSha: verdict.headSha,
      githubLogin: connection.githubLogin,
      event: input.event,
      body: sanitizedBody,
    };
  } catch (err) {
    // Only release the `submitting` claim if GitHub has NOT already accepted
    // the review; otherwise releasing back to `active` would allow a retry to
    // post a duplicate review.
    if (!postedToGithub && !(err instanceof VerdictStaleError)) {
      await deps.verdictRepo.releaseSubmitting(verdict.id, input.telegramUserId, now);
    }
    throw err;
  }
}
