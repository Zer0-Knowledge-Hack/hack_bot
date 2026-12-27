// Inbound ClickUp webhooks: signature check and the mapping of the payload to
// the changes the bot announces. Every other change is dropped here.

import type { TrackerChange, TrackerEvent, TrackerPerson } from "../../domain/clickup";
import { timingSafeCompare } from "../crypto/timing-safe-compare";

const SIGNATURE_PATTERN = /^[0-9a-f]{64}$/;
const TASK_ID = /^[\w-]{1,64}$/;
const REVIEW = /review|revisi[oó]n/i;
// ClickUp has no cancelled type: such a status is `done` or `closed` too.
const CANCELLED = /cancel/i;

export const isClickUpSignature = (header: string | undefined): header is string =>
  header !== undefined && SIGNATURE_PATTERN.test(header);

export async function verifyClickUpSignature(rawBody: ArrayBuffer, signature: string, secret: string): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, rawBody);
  const expected = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return timingSafeCompare(signature, expected);
}

interface HistoryItem {
  id?: unknown;
  field?: unknown;
  user?: { username?: unknown } | null;
  comment?: { comment?: unknown; text_content?: unknown; assignee?: unknown } | null;
  before?: { status?: unknown } | null;
  after?: { id?: unknown; username?: unknown; status?: unknown; type?: unknown } | null;
}

function toPerson(value: unknown, fallback?: unknown): TrackerPerson | null {
  const { id, username } = (value ?? {}) as { id?: unknown; username?: unknown };
  const name = typeof username === "string" ? username : fallback;
  return typeof id === "number" && typeof name === "string" ? { id, name } : null;
}

// The comment's text, and who it mentions or is assigned to, each once.
function readComment(comment: NonNullable<HistoryItem["comment"]>): { comment: string; people: TrackerPerson[] } {
  const segments = (Array.isArray(comment.comment) ? comment.comment : []).filter(
    (segment): segment is { type?: unknown; text?: unknown; user?: unknown } =>
      typeof segment === "object" && segment !== null,
  );
  const people = new Map<number, TrackerPerson>();
  const add = (person: TrackerPerson | null) => {
    if (person) people.set(person.id, person);
  };
  for (const segment of segments) {
    if (segment.type !== "tag") continue;
    add(toPerson(segment.user, typeof segment.text === "string" ? segment.text.replace(/^@/, "") : undefined));
  }
  add(toPerson(comment.assignee));
  const text =
    typeof comment.text_content === "string"
      ? comment.text_content
      : segments.map((segment) => (typeof segment.text === "string" ? segment.text : "")).join("");
  return { comment: text, people: [...people.values()] };
}

function toChange(event: string, item: HistoryItem): TrackerChange | null {
  const actor = item.user?.username;
  if (typeof item.id !== "string" || typeof actor !== "string") return null;
  const base = { historyItemId: item.id, actor };

  if (event === "taskCreated") return { ...base, kind: "created" };
  if (event === "taskAssigneeUpdated") {
    // Only additions.
    if (item.field !== "assignee_add") return null;
    const assignee = item.after?.username;
    if (typeof assignee !== "string") return null;
    const person = toPerson(item.after);
    return { ...base, kind: "assigned", assignee, ...(person && { people: [person] }) };
  }
  if (event === "taskCommentPosted") {
    if (item.field !== "comment" || typeof item.comment !== "object" || item.comment === null) return null;
    return { ...base, kind: "commented", ...readComment(item.comment) };
  }
  if (event !== "taskStatusUpdated" || item.field !== "status") return null;
  // No previous status means the task was just created, already announced.
  if (!item.before?.status) return null;
  const { status, type } = item.after ?? {};
  if (type === "done" || type === "closed") {
    return typeof status === "string" && CANCELLED.test(status) ? null : { ...base, kind: "completed" };
  }
  return typeof status === "string" && REVIEW.test(status) ? { ...base, kind: "review" } : null;
}

// Null when the payload does not name a webhook.
export function parseClickUpEvent(payload: unknown): TrackerEvent | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { event, webhook_id, task_id, history_items } = payload as Record<string, unknown>;
  if (typeof webhook_id !== "string") return null;

  const empty = { webhookId: webhook_id, taskId: "", changes: [] };
  if (typeof event !== "string" || typeof task_id !== "string" || !TASK_ID.test(task_id)) return empty;
  let items = (Array.isArray(history_items) ? history_items : []).filter(
    (item): item is HistoryItem => typeof item === "object" && item !== null,
  );
  // A creation is one notice, whatever it lists.
  if (event === "taskCreated") items = items.slice(0, 1);
  const changes = items.map((item) => toChange(event, item)).filter((change) => change !== null);
  return { webhookId: webhook_id, taskId: task_id, changes };
}
