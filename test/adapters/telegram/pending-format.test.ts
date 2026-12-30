import { describe, expect, it } from "vitest";
import { clickupCopy, pendingCopy } from "../../../src/adapters/telegram/copy";
import { formatDailyDigest, formatMyPending } from "../../../src/adapters/telegram/pending-format";
import type { RepoFullName } from "../../../src/domain/github";
import type { GithubPendingItem, TrackerTask } from "../../../src/domain/ports";
import type { MyPendingResult } from "../../../src/domain/usecases/list-my-pending";

const items = (kind: "issues" | "pull", count: number): GithubPendingItem[] =>
  Array.from({ length: count }, (_, i) => ({
    repo: "org/repo" as RepoFullName,
    number: i + 1,
    title: `${kind} title that is about as long as a real one ${i + 1}`,
    url: `https://github.com/org/repo/${kind}/${i + 1}`,
    updatedAt: "",
  }));

const tasks = (count: number): TrackerTask[] =>
  Array.from({ length: count }, (_, i) => ({
    name: `Task with a name of a realistic length ${i + 1}`,
    status: "open",
    dueDate: null,
    url: `https://app.clickup.com/t/${i + 1}`,
  }));

const pending = (counts: { tasks: number; issues: number; reviews: number }, hasMore = false): MyPendingResult => ({
  clickUp: { kind: "ok", result: { kind: "tasks", tasks: tasks(counts.tasks), hasMore } },
  github: {
    kind: "ok",
    assignedIssues: items("issues", counts.issues),
    reviewRequests: items("pull", counts.reviews),
    hasMore,
  },
});

// The items shown and the number said to be left out, per section heading.
function sectionOf(text: string, heading: string) {
  const body = text.split("\n\n").find((block) => block.startsWith(heading)) ?? "";
  return {
    shown: body.split("\n").filter((line) => line.startsWith("• ")).length,
    left: Number(/^…y (\d+) más$/m.exec(body)?.[1] ?? 0),
  };
}

const { githubReviewsSection, githubIssuesSection, clickUpSection } = pendingCopy;

describe("pending list format", () => {
  it("puts review requests first, then issues, then ClickUp tasks", () => {
    const text = formatMyPending(pending({ tasks: 1, issues: 1, reviews: 1 }));
    const places = [githubReviewsSection, githubIssuesSection, clickUpSection].map((s) => text.indexOf(s));
    expect(places[0]).toBeGreaterThan(0);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(text).not.toContain("más");
  });

  it.each([
    ["/pending", formatMyPending],
    ["the daily digest", formatDailyDigest],
  ])("shows part of every section and counts the rest when %s is too long", (_name, format) => {
    const text = format(pending({ tasks: 10, issues: 29, reviews: 16 }));
    expect(text.length).toBeLessThanOrEqual(4096);
    for (const [heading, total] of [
      [githubReviewsSection, 16],
      [githubIssuesSection, 29],
      [clickUpSection, 10],
    ] as const) {
      const { shown, left } = sectionOf(text, heading);
      expect(shown).toBeGreaterThanOrEqual(5);
      expect(shown + left).toBe(total);
    }
  });

  it("gives the space a short section does not need to the others", () => {
    const text = formatMyPending(pending({ tasks: 1, issues: 60, reviews: 1 }));
    expect(sectionOf(text, githubReviewsSection)).toEqual({ shown: 1, left: 0 });
    expect(sectionOf(text, clickUpSection)).toEqual({ shown: 1, left: 0 });
    const issues = sectionOf(text, githubIssuesSection);
    expect(issues.shown).toBeGreaterThan(20);
    expect(issues.shown + issues.left).toBe(60);
  });

  it("keeps the notes about more items and unavailable sources when the list is cut", () => {
    const text = formatMyPending(pending({ tasks: 40, issues: 40, reviews: 40 }, true));
    expect(text).toContain(pendingCopy.moreInGithub);
    expect(text).toContain(clickupCopy.moreInClickUp);

    const noClickUp = formatMyPending({
      ...pending({ tasks: 0, issues: 80, reviews: 0 }),
      clickUp: { kind: "unavailable" },
    });
    expect(noClickUp.length).toBeLessThanOrEqual(4096);
    expect(noClickUp).toContain(pendingCopy.clickUpUnavailable);
  });

  it.each([
    ["/pending", formatMyPending],
    ["the daily digest", formatDailyDigest],
  ])("says once in %s that GitHub has more items, with or without a GitHub section", (_name, format) => {
    for (const counts of [
      { tasks: 1, issues: 0, reviews: 0 },
      { tasks: 1, issues: 1, reviews: 1 },
    ]) {
      expect(format(pending(counts, true)).split(pendingCopy.moreInGithub)).toHaveLength(2);
      expect(format(pending(counts, false))).not.toContain(pendingCopy.moreInGithub);
    }
  });

  it("stays within the limit even when the notes alone do not fit", () => {
    const workspaces = Array.from({ length: 300 }, (_, i) => ({ id: String(i), name: `Workspace number ${i}` }));
    const text = formatMyPending({
      ...pending({ tasks: 0, issues: 0, reviews: 1 }),
      clickUp: { kind: "ok", result: { kind: "choose-workspace", workspaces } },
    });
    expect(text.length).toBeLessThanOrEqual(4096);
  });

  it("counts an item too long to fit instead of going over the limit", () => {
    const long = pending({ tasks: 1, issues: 0, reviews: 1 });
    if (long.clickUp.kind === "ok" && long.clickUp.result.kind === "tasks") {
      long.clickUp.result.tasks[0]!.name = "x".repeat(5000);
    }
    const text = formatMyPending(long);
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(sectionOf(text, clickUpSection)).toEqual({ shown: 0, left: 1 });
    expect(sectionOf(text, githubReviewsSection).shown).toBe(1);
  });
});
