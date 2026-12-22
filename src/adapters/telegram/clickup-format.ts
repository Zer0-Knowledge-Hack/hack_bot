import { formatShortDate } from "../../domain/copy";
import { joinLinesWithinLimit } from "../../domain/text-limit";
import type { MyTasksResult } from "../../domain/usecases/list-my-tasks";
import { clickupCopy } from "./copy";

const REPLY_MAX = 4096;

export function formatMyTasks(result: MyTasksResult): string {
  switch (result.kind) {
    case "choose-workspace":
      return clickupCopy.chooseWorkspace(result.workspaces.map((w) => `${w.name} (${w.id})`));
    case "workspace-unavailable":
      return clickupCopy.workspaceUnavailable;
    case "no-workspace":
      return clickupCopy.noWorkspace;
    case "tasks": {
      if (result.tasks.length === 0) return clickupCopy.noTasks;
      const lines = result.tasks.map((t) =>
        clickupCopy.taskLine(t.name, t.status, t.dueDate === null ? null : formatShortDate(t.dueDate), t.url),
      );
      const footer = result.hasMore ? `\n${clickupCopy.moreInClickUp}` : "";
      return (
        joinLinesWithinLimit([clickupCopy.tasksHeader, ...lines], REPLY_MAX - footer.length) + footer
      );
    }
  }
}
