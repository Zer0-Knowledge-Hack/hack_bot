import { describe, expect, it, vi } from "vitest";
import {
  UnauthorizedError,
  UserGithubNotConnectedError,
  VerdictStaleError,
} from "../../../src/domain/errors";
import type { PrTriageVerdict } from "../../../src/domain/entities";
import type { RepoFullName } from "../../../src/domain/github";
import { asTeamId } from "../../../src/domain/ids";
import {
  submitPrReview,
  type SubmitPrReviewDeps,
} from "../../../src/domain/usecases/submit-pr-review";
import { fakeClock } from "../../fakes";

function activeVerdict(overrides: Partial<PrTriageVerdict> = {}): PrTriageVerdict {
  return {
    id: "v-1",
    teamId: asTeamId("team-1"),
    repo: "acme/webapp" as RepoFullName,
    prNumber: 12,
    headSha: "sha-original-111",
    telegramUserId: 7001,
    status: "active",
    verdict: "approve",
    summary: "Looks good",
    draftedComment: "LGTM!\nCo-Authored-By: AI Bot <bot@example.com>",
    pendingEdit: false,
    dmMessageId: 99,
    expiresAt: 50_000,
    createdAt: 10_000,
    updatedAt: 10_000,
    ...overrides,
  };
}

function makeDeps(verdict: PrTriageVerdict | null, overrides: Partial<SubmitPrReviewDeps> = {}) {
  const submitReview = vi.fn(async () => {});
  const markVoided = vi.fn(async () => {});
  const claimSubmitting = vi.fn(async () => true);
  const releaseSubmitting = vi.fn(async () => {});
  const markSubmitted = vi.fn(async () => true);

  const deps: SubmitPrReviewDeps = {
    verdictRepo: {
      create: vi.fn(async () => {}),
      findById: vi.fn(async () => verdict),
      findPendingEditForUser: vi.fn(async () => null),
      voidActiveForPr: vi.fn(async () => 0),
      markVoided,
      claimSubmitting,
      releaseSubmitting,
      markPendingEdit: vi.fn(async () => true),
      clearPendingEditForUser: vi.fn(async () => true),
      updateDraftComment: vi.fn(async () => true),
      markSubmitted,
      setDmMessageId: vi.fn(async () => {}),
    },
    userGithubOAuthRepo: {
      getConnection: vi.fn(async () => ({
        telegramUserId: 7001,
        githubLogin: "alice",
        accessToken: "gho_user_verified_token",
        updatedAt: 1000,
      })),
      saveConnection: vi.fn(async () => {}),
      deleteConnection: vi.fn(async () => {}),
      startState: vi.fn(async () => {}),
      takeState: vi.fn(async () => null),
      awaitCode: vi.fn(async () => true),
      takeCode: vi.fn(async () => null),
      removeState: vi.fn(async () => {}),
    },
    githubUserReviewClient: {
      getPullRequestHeadSha: vi.fn(async () => "sha-original-111"),
      submitReview,
    },
    clock: fakeClock(20_000),
    ...overrides,
  };

  return { deps, submitReview, markVoided, claimSubmitting, releaseSubmitting, markSubmitted };
}

describe("submitPrReview", () => {
  it("submits user-signed review after verifying head_sha and sanitizing AI attribution", async () => {
    const { deps, submitReview, markSubmitted } = makeDeps(activeVerdict());

    const res = await submitPrReview(
      { verdictId: "v-1", telegramUserId: 7001, event: "APPROVE" },
      deps,
    );

    expect(res).toEqual({
      repo: "acme/webapp",
      prNumber: 12,
      headSha: "sha-original-111",
      githubLogin: "alice",
      event: "APPROVE",
      body: "LGTM!",
    });
    expect(submitReview).toHaveBeenCalledWith("gho_user_verified_token", {
      repo: "acme/webapp",
      prNumber: 12,
      commitId: "sha-original-111",
      event: "APPROVE",
      body: "LGTM!",
    });
    expect(markSubmitted).toHaveBeenCalledWith("v-1", 7001, 20_000);
  });

  it("refuses and voids verdict when GitHub head_sha changed since triage", async () => {
    const { deps, submitReview, markVoided } = makeDeps(activeVerdict(), {
      githubUserReviewClient: {
        getPullRequestHeadSha: vi.fn(async () => "sha-newer-222"),
        submitReview: vi.fn(async () => {}),
      },
    });

    await expect(
      submitPrReview({ verdictId: "v-1", telegramUserId: 7001, event: "APPROVE" }, deps),
    ).rejects.toMatchObject({ name: VerdictStaleError.name, reason: "sha-mismatch" });

    expect(markVoided).toHaveBeenCalledWith("v-1", 20_000);
    expect(submitReview).not.toHaveBeenCalled();
  });

  it("refuses when verdict is voided or expired", async () => {
    const voided = makeDeps(activeVerdict({ status: "voided" }));
    await expect(
      submitPrReview({ verdictId: "v-1", telegramUserId: 7001, event: "APPROVE" }, voided.deps),
    ).rejects.toMatchObject({ name: VerdictStaleError.name, reason: "voided" });

    const expired = makeDeps(activeVerdict({ expiresAt: 15_000 }));
    await expect(
      submitPrReview({ verdictId: "v-1", telegramUserId: 7001, event: "APPROVE" }, expired.deps),
    ).rejects.toMatchObject({ name: VerdictStaleError.name, reason: "expired" });
  });

  it("refuses when user has no verified GitHub OAuth connection", async () => {
    const { deps } = makeDeps(activeVerdict(), {
      userGithubOAuthRepo: {
        getConnection: vi.fn(async () => null),
        saveConnection: vi.fn(async () => {}),
        deleteConnection: vi.fn(async () => {}),
        startState: vi.fn(async () => {}),
        takeState: vi.fn(async () => null),
        awaitCode: vi.fn(async () => true),
        takeCode: vi.fn(async () => null),
        removeState: vi.fn(async () => {}),
      },
    });

    await expect(
      submitPrReview({ verdictId: "v-1", telegramUserId: 7001, event: "APPROVE" }, deps),
    ).rejects.toThrow(UserGithubNotConnectedError);
  });

  it("refuses forged callback event that does not match verdict.verdict", async () => {
    const { deps, submitReview } = makeDeps(activeVerdict({ verdict: "review_locally" }));
    await expect(
      submitPrReview({ verdictId: "v-1", telegramUserId: 7001, event: "APPROVE" }, deps),
    ).rejects.toThrow(UnauthorizedError);
    expect(submitReview).not.toHaveBeenCalled();

    const rc = makeDeps(activeVerdict({ verdict: "request_changes" }));
    await expect(
      submitPrReview({ verdictId: "v-1", telegramUserId: 7001, event: "APPROVE" }, rc.deps),
    ).rejects.toThrow(UnauthorizedError);
  });

  it("prevents duplicate submission via atomic claimSubmitting and releases on GitHub failure", async () => {
    const { deps, submitReview, claimSubmitting } = makeDeps(activeVerdict());
    claimSubmitting.mockResolvedValueOnce(false);

    await expect(
      submitPrReview({ verdictId: "v-1", telegramUserId: 7001, event: "APPROVE" }, deps),
    ).rejects.toMatchObject({ name: VerdictStaleError.name, reason: "submitted" });
    expect(submitReview).not.toHaveBeenCalled();

    const failing = makeDeps(activeVerdict(), {
      githubUserReviewClient: {
        getPullRequestHeadSha: vi.fn(async () => "sha-original-111"),
        submitReview: vi.fn(async () => {
          throw new Error("transient failure");
        }),
      },
    });
    await expect(
      submitPrReview({ verdictId: "v-1", telegramUserId: 7001, event: "APPROVE" }, failing.deps),
    ).rejects.toThrow("transient failure");
    expect(failing.releaseSubmitting).toHaveBeenCalledWith("v-1", 7001, 20_000);
  });

  it("does NOT release submitting claim if markSubmitted throws after GitHub already accepted the review", async () => {
    const { deps, submitReview, releaseSubmitting } = makeDeps(activeVerdict());
    (deps.verdictRepo.markSubmitted as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("D1 write failed after GitHub POST"),
    );

    await expect(
      submitPrReview({ verdictId: "v-1", telegramUserId: 7001, event: "APPROVE" }, deps),
    ).rejects.toThrow("D1 write failed after GitHub POST");

    expect(submitReview).toHaveBeenCalledTimes(1);
    expect(releaseSubmitting).not.toHaveBeenCalled();
  });
});
