import { TRACKER_NOTICE_HEADERS, TRACKER_NOTICE_LABELS } from "./copy";

// The task changes worth announcing. The adapter (adapters/clickup/webhook) is
// the only place that reads the raw payload.
export interface TrackerPerson {
  id: number;
  name: string;
}

export const TRACKER_EVENT_KINDS = ["created", "assigned", "commented", "review", "completed"] as const;
export type TrackerEventKind = (typeof TRACKER_EVENT_KINDS)[number];

export interface TrackerChange {
  historyItemId: string;
  kind: TrackerEventKind;
  actor: string;
  assignee?: string;
  // Who has to act: the new assignee, or those a comment names or is assigned to.
  people?: TrackerPerson[];
}

export interface TrackerEvent {
  webhookId: string;
  taskId: string;
  changes: TrackerChange[];
}

// A range of the notice text, in UTF-16 units as Telegram counts them.
export type TextSpan = { type: "mention"; offset: number; length: number; telegramUserId: number };

export interface TrackerNotice {
  text: string;
  spans: TextSpan[];
}

const NAME_MAX = 256;

// Messages are plain text, so markup is inert. Tracker text can still add lines
// that look like the bot's own, reorder them, mention people or offer a command
// to tap, so all of that is defused.
function oneLine(text: string): string {
  return text.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
}

// Only a link with a real host or an IPv4 address is one.
const LINK = /(?<![\p{L}\p{N}_])(https?:\/\/(?:(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}|(?:\d{1,3}\.){3}\d{1,3})(?::\d+)?(?:[/?#][^\s<>"«»]*)?)/u;

// An at sign mentions, and Telegram reads a slash as a command unless a word
// precedes it. Links are left whole: neither works inside one.
function defuse(text: string): string {
  return text
    .split(LINK)
    .map((part, index) =>
      index % 2 ? part : part.replace(/@/g, "@\u200b").replace(/(?<!\w)\/(?=\w)/g, "/\u200b"),
    )
    .join("");
}

// Tracker text made safe to show in a message.
export const plain = (name: string): string => defuse(oneLine(name).slice(0, NAME_MAX));

export interface TrackerNoticeTask {
  // Null when the task could not be read.
  name: string | null;
  // "folder / list".
  location: string | null;
  url: string;
}

// One item per line, with a blank line between blocks. Never the comment text.
// `telegramIds` maps a tracker user id to the Telegram user connected to it.
export function formatTrackerNotice(
  change: TrackerChange,
  task: TrackerNoticeTask,
  telegramIds = new Map<number, number>(),
): TrackerNotice {
  const spans: TextSpan[] = [];
  let text = `${TRACKER_NOTICE_HEADERS[change.kind]}\n`;
  const line = (label: string, value: string) => {
    text += `\n${label} ${value}`;
  };
  if (task.name !== null) line(TRACKER_NOTICE_LABELS.task, plain(task.name));
  if (task.location !== null) line(TRACKER_NOTICE_LABELS.location, plain(task.location));
  line(TRACKER_NOTICE_LABELS.actor, plain(change.actor));

  const people = change.people ?? [];
  const names =
    change.kind === "assigned" ? [plain(change.assignee ?? "")] : people.map((person) => plain(person.name));
  if (names.length > 0) {
    text += `\n${TRACKER_NOTICE_LABELS.recipients} `;
    names.forEach((name, index) => {
      if (index > 0) text += ", ";
      const person = people[index];
      const telegramUserId = person && telegramIds.get(person.id);
      if (telegramUserId !== undefined) {
        spans.push({ type: "mention", offset: text.length, length: name.length, telegramUserId });
      }
      text += name;
    });
  }
  text += `\n\n${TRACKER_NOTICE_LABELS.link} ${task.url}`;
  return { text, spans };
}
