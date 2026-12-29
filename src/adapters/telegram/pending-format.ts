import { formatShortDate } from "../../domain/copy";
import { joinLinesWithinLimit } from "../../domain/text-limit";
import {
  hasPendingItems,
  type MyPendingResult,
} from "../../domain/usecases/list-my-pending";
import { clickupCopy, pendingCopy } from "./copy";

const REPLY_MAX = 4096;

function allConfiguredSourcesSucceeded(result: MyPendingResult): boolean {
  const clickUpOk =
    result.clickUp.kind === "not-configured" ||
    (result.clickUp.kind === "ok" && result.clickUp.result.kind === "tasks");
  const githubOk =
    result.github.kind === "not-configured" || result.github.kind === "ok";
  return clickUpOk && githubOk;
}

function formatPendingBody(result: MyPendingResult, header: string): string {
  if (
    result.clickUp.kind === "not-configured" &&
    result.github.kind === "not-configured"
  ) {
    return pendingCopy.noneConfigured;
  }

  const lines: string[] = [header];
  const notes: string[] = [];

  // ClickUp section
  if (result.clickUp.kind === "ok") {
    const cu = result.clickUp.result;
    if (cu.kind === "tasks" && cu.tasks.length > 0) {
      lines.push("", pendingCopy.clickUpSection);
      for (const t of cu.tasks) {
        lines.push(
          clickupCopy.taskLine(
            t.name,
            t.status,
            t.dueDate === null ? null : formatShortDate(t.dueDate),
            t.url,
          ),
        );
      }
      if (cu.hasMore) {
        lines.push(clickupCopy.moreInClickUp);
      }
    } else if (cu.kind === "choose-workspace") {
      notes.push(
        clickupCopy.chooseWorkspace(cu.workspaces.map((w) => `${w.name} (${w.id})`)),
      );
    } else if (cu.kind === "workspace-unavailable") {
      notes.push(clickupCopy.workspaceUnavailable);
    } else if (cu.kind === "no-workspace") {
      notes.push(clickupCopy.noWorkspace);
    }
  } else if (result.clickUp.kind === "not-connected") {
    notes.push(pendingCopy.clickUpNotConnected);
  } else if (result.clickUp.kind === "rate-limited") {
    notes.push(pendingCopy.clickUpRateLimited);
  } else if (result.clickUp.kind === "unavailable") {
    notes.push(pendingCopy.clickUpUnavailable);
  }

  // GitHub section
  if (result.github.kind === "ok") {
    if (result.github.assignedIssues.length > 0) {
      lines.push("", pendingCopy.githubIssuesSection);
      for (const issue of result.github.assignedIssues) {
        lines.push(
          pendingCopy.githubItemLine(issue.repo, issue.number, issue.title, issue.url),
        );
      }
    }
    if (result.github.reviewRequests.length > 0) {
      lines.push("", pendingCopy.githubReviewsSection);
      for (const pr of result.github.reviewRequests) {
        lines.push(pendingCopy.githubItemLine(pr.repo, pr.number, pr.title, pr.url));
      }
    }
    if (result.github.hasMore) {
      lines.push(pendingCopy.moreInGithub);
    }
  } else if (result.github.kind === "no-github-username") {
    notes.push(pendingCopy.githubNoUsername);
  } else if (result.github.kind === "no-linked-repos") {
    notes.push(pendingCopy.githubNoRepos);
  } else if (result.github.kind === "unavailable") {
    notes.push(pendingCopy.githubUnavailable);
  }

  if (!hasPendingItems(result)) {
    if (allConfiguredSourcesSucceeded(result)) {
      return pendingCopy.nothingPending;
    }
    return joinLinesWithinLimit(
      [header, "", ...notes],
      REPLY_MAX,
      header,
    );
  }

  if (notes.length > 0) {
    lines.push("", ...notes);
  }

  return joinLinesWithinLimit(lines, REPLY_MAX, pendingCopy.nothingPending);
}

export function formatMyPending(result: MyPendingResult): string {
  return formatPendingBody(result, pendingCopy.header);
}

export function formatDailyDigest(result: MyPendingResult): string {
  return formatPendingBody(result, pendingCopy.digestHeader);
}
