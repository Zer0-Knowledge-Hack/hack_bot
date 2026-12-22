import { TRACKER_NOTICE_HEADERS } from "./copy";

// The task changes worth announcing. The adapter (adapters/clickup/webhook) is
// the only place that reads the raw payload.
export interface TrackerChange {
  historyItemId: string;
  kind: "created" | "assigned" | "review" | "completed";
  actor: string;
  assignee?: string;
}

export interface TrackerEvent {
  webhookId: string;
  taskId: string;
  changes: TrackerChange[];
}

const NAME_MAX = 256;

// Messages are plain text, so markup is inert. A name can still add lines that
// look like the bot's own, or mention people, so both are defused.
function plain(name: string): string {
  return name.replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, NAME_MAX).replace(/@/g, "@\u200b");
}

export function formatTrackerNotice(change: TrackerChange, task: { name: string | null; url: string }): string {
  const header = TRACKER_NOTICE_HEADERS[change.kind](plain(change.actor), plain(change.assignee ?? ""));
  return [header, task.name === null ? null : plain(task.name), task.url]
    .filter((line): line is string => line !== null)
    .join("\n");
}
