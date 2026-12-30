import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_CHANGED_LINES,
  evaluatePrPreFilter,
  matchesPathPattern,
} from "../../../src/domain/triage/pre-filter";

describe("evaluatePrPreFilter", () => {
  it("routes a clean small PR to ai_triage", () => {
    const decision = evaluatePrPreFilter({
      isDraft: false,
      ciState: "passing",
      totalChangedLines: 120,
      changedPaths: ["src/ui/button.tsx", "test/ui/button.test.tsx"],
    });
    expect(decision).toEqual({ route: "ai_triage" });
  });

  it("routes draft PRs to review_locally", () => {
    const decision = evaluatePrPreFilter({
      isDraft: true,
      ciState: "passing",
      totalChangedLines: 10,
      changedPaths: ["README.md"],
    });
    expect(decision).toEqual({
      route: "review_locally",
      reasons: [{ kind: "draft" }],
    });
  });

  it("routes CI-failing PRs to review_locally", () => {
    const decision = evaluatePrPreFilter({
      isDraft: false,
      ciState: "failing",
      totalChangedLines: 10,
      changedPaths: ["src/app.ts"],
    });
    expect(decision).toEqual({
      route: "review_locally",
      reasons: [{ kind: "ci_failing" }],
    });
  });

  it("routes PRs exceeding 400 total changed lines to review_locally, allowing exactly 400", () => {
    expect(
      evaluatePrPreFilter({
        isDraft: false,
        ciState: "passing",
        totalChangedLines: DEFAULT_MAX_CHANGED_LINES,
        changedPaths: ["src/app.ts"],
      }),
    ).toEqual({ route: "ai_triage" });

    expect(
      evaluatePrPreFilter({
        isDraft: false,
        ciState: "passing",
        totalChangedLines: DEFAULT_MAX_CHANGED_LINES + 1,
        changedPaths: ["src/app.ts"],
      }),
    ).toEqual({
      route: "review_locally",
      reasons: [{ kind: "lines_exceeded", totalLines: 401, maxLines: 400 }],
    });
  });

  it.each([
    ["contracts/Vault.sol", "contracts/**"],
    [".github/workflows/ci.yml", ".github/workflows/**"],
    ["migrations/0016_user_ai.sql", "migrations/**"],
    ["src/adapters/crypto/aes-gcm-cipher.ts", "auth/security/crypto"],
    ["src/auth/login.ts", "auth/security/crypto"],
    ["src/security/policy.ts", "auth/security/crypto"],
    ["src/oauth/token.ts", "auth/security/crypto"],
    ["src/services/auth-service.ts", "auth/security/crypto"],
    ["src/adapters/github/user-oauth.ts", "auth/security/crypto"],
    ["src/adapters/d1/user-github-oauth-repo.ts", "auth/security/crypto"],
    ["src/adapters/crypto/key-ring.ts", "auth/security/crypto"],
  ])("routes default sensitive path %s to review_locally (%s)", (path, expectedPattern) => {
    const decision = evaluatePrPreFilter({
      isDraft: false,
      ciState: "passing",
      totalChangedLines: 25,
      changedPaths: [path],
    });
    expect(decision).toEqual({
      route: "review_locally",
      reasons: [{ kind: "sensitive_path", path, matchedPattern: expectedPattern }],
    });
  });

  it("applies per-repo extra sensitive paths", () => {
    const decision = evaluatePrPreFilter({
      isDraft: false,
      ciState: "passing",
      totalChangedLines: 15,
      changedPaths: ["packages/billing/stripe.ts"],
      extraSensitivePaths: ["packages/billing/**"],
    });
    expect(decision).toEqual({
      route: "review_locally",
      reasons: [
        {
          kind: "sensitive_path",
          path: "packages/billing/stripe.ts",
          matchedPattern: "packages/billing/**",
        },
      ],
    });
  });

  it("matches glob patterns accurately including basename patterns without slashes", () => {
    expect(matchesPathPattern("contracts/a/b/Token.sol", "contracts/**")).toBe(true);
    expect(matchesPathPattern("src/contracts/Token.sol", "contracts/**")).toBe(false);
    expect(matchesPathPattern("infra/prod/main.tf", "infra/**/*.tf")).toBe(true);
    expect(matchesPathPattern("src/tokens/Vault.sol", "*.sol")).toBe(true);
  });

  it("routes CI error or truncated file list to review_locally", () => {
    expect(
      evaluatePrPreFilter({
        isDraft: false,
        ciState: "error",
        totalChangedLines: 10,
        changedPaths: ["src/app.ts"],
      }),
    ).toEqual({
      route: "review_locally",
      reasons: [{ kind: "ci_unavailable" }],
    });

    expect(
      evaluatePrPreFilter({
        isDraft: false,
        ciState: "passing",
        totalChangedLines: 10,
        changedPaths: ["src/app.ts"],
        filesTruncated: true,
      }),
    ).toEqual({
      route: "review_locally",
      reasons: [{ kind: "files_truncated" }],
    });
  });
});
