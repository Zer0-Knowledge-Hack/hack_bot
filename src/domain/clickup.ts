import { TRACKER_NOTICE_HEADERS, TRACKER_NOTICE_RECIPIENTS } from "./copy";

// The task changes worth announcing. The adapter (adapters/clickup/webhook) is
// the only place that reads the raw payload.
export interface TrackerPerson {
  id: number;
  name: string;
}

export interface TrackerChange {
  historyItemId: string;
  kind: "created" | "assigned" | "commented" | "review" | "completed";
  actor: string;
  assignee?: string;
  // Who has to act: the new assignee, or those a comment names or is assigned to.
  people?: TrackerPerson[];
  comment?: string;
}

export interface TrackerEvent {
  webhookId: string;
  taskId: string;
  changes: TrackerChange[];
}

// A range of the notice text, in UTF-16 units as Telegram counts them.
export type TextSpan =
  | { type: "mention"; offset: number; length: number; telegramUserId: number }
  | { type: "quote"; offset: number; length: number };

export interface TrackerNotice {
  text: string;
  spans: TextSpan[];
}

const NAME_MAX = 256;
const EXCERPT_MAX = 300;

// Messages are plain text, so markup is inert. Tracker text can still add lines
// that look like the bot's own, reorder them, mention people or offer a command
// to tap, so all of that is defused.
function oneLine(text: string): string {
  return text.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
}

// Only a link with a real host, an IPv4 address or localhost is one.
const LINK = /(?<![\p{L}\p{N}_])(https?:\/\/(?:(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}|(?:\d{1,3}\.){3}\d{1,3}|localhost)(?::\d+)?(?:[/?#][^\s<>"«»]*)?)/u;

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

const plain = (name: string): string => defuse(oneLine(name).slice(0, NAME_MAX));

function excerpt(comment: string): string {
  const chars = Array.from(oneLine(comment));
  return defuse(chars.length > EXCERPT_MAX ? `${chars.slice(0, EXCERPT_MAX).join("")}…` : chars.join(""));
}

// `telegramIds` maps a tracker user id to the Telegram user connected to it.
export function formatTrackerNotice(
  change: TrackerChange,
  task: { name: string | null; url: string },
  { telegramIds = new Map<number, number>(), showComment = false } = {},
): TrackerNotice {
  const spans: TextSpan[] = [];
  let text = TRACKER_NOTICE_HEADERS[change.kind](plain(change.actor), plain(change.assignee ?? ""));
  const mention = (offset: number, name: string, person: TrackerPerson) => {
    const telegramUserId = telegramIds.get(person.id);
    if (telegramUserId !== undefined) spans.push({ type: "mention", offset, length: name.length, telegramUserId });
  };
  const people = change.people ?? [];
  // The header ends with the assignee's name.
  if (change.kind === "assigned" && people[0]) {
    const name = plain(people[0].name);
    mention(text.length - name.length, name, people[0]);
  }
  for (const line of [task.name === null ? null : plain(task.name), task.url]) {
    if (line !== null) text += `\n${line}`;
  }
  if (change.kind !== "commented") return { text, spans };

  const quote = showComment ? excerpt(change.comment ?? "") : "";
  if (quote) {
    spans.push({ type: "quote", offset: text.length + 1, length: quote.length });
    text += `\n${quote}`;
  }
  people.forEach((person, index) => {
    text += index === 0 ? `\n${TRACKER_NOTICE_RECIPIENTS} ` : ", ";
    const name = plain(person.name);
    mention(text.length, name, person);
    text += name;
  });
  return { text, spans };
}
