import { formatShortDate } from "../../domain/copy";
import { joinLinesWithinLimit, joinSectionsWithinLimit, type TextSection } from "../../domain/text-limit";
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

  const sections: TextSection[] = [];
  const notes: string[] = [];

  // Reviews go first: someone else is waiting for them.
  if (result.github.kind === "ok") {
    const { reviewRequests, assignedIssues, hasMore } = result.github;
    const github = [
      { heading: pendingCopy.githubReviewsSection, found: reviewRequests },
      { heading: pendingCopy.githubIssuesSection, found: assignedIssues },
    ].filter(({ found }) => found.length > 0);
    github.forEach(({ heading, found }, i) => {
      sections.push({
        heading,
        items: found.map((item) => pendingCopy.githubItemLine(item.repo, item.number, item.title, item.url)),
        // Said once, after the last GitHub section.
        ...(hasMore && i === github.length - 1 ? { footer: pendingCopy.moreInGithub } : {}),
      });
    });
    // With no GitHub section to close, the notice still has to be said.
    if (hasMore && github.length === 0) notes.push(pendingCopy.moreInGithub);
  }

  // ClickUp section
  if (result.clickUp.kind === "ok") {
    const cu = result.clickUp.result;
    if (cu.kind === "tasks" && cu.tasks.length > 0) {
      sections.push({
        heading: pendingCopy.clickUpSection,
        items: cu.tasks.map((t) =>
          clickupCopy.taskLine(
            t.name,
            t.status,
            t.dueDate === null ? null : formatShortDate(t.dueDate),
            t.url,
          ),
        ),
        ...(cu.hasMore ? { footer: clickupCopy.moreInClickUp } : {}),
      });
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

  if (result.github.kind === "no-github-username") {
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

  return joinSectionsWithinLimit(header, sections, notes, REPLY_MAX);
}

export function formatMyPending(result: MyPendingResult): string {
  return formatPendingBody(result, pendingCopy.header);
}

export function formatDailyDigest(result: MyPendingResult): string {
  return formatPendingBody(result, pendingCopy.digestHeader);
}
