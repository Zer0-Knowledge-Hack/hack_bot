import type { TeamId } from "../ids";
import type { NlSlots } from "../nl/intents";
import type { FeedbackRepo, TaskTracker, TrackerSettingsRepo } from "../ports";

const TITLE_MAX = 200;

export interface ProposeTaskDeps {
  taskTracker: TaskTracker;
  trackerSettingsRepo: TrackerSettingsRepo;
  feedbackRepo?: FeedbackRepo;
}

export type ProposeTaskResult =
  | { kind: "ok"; slots: NlSlots }
  | { kind: "no-list" }
  | { kind: "no-title" }
  | { kind: "note-not-found" };

// Builds what the requester is asked to confirm: title and destination list.
// Nothing is created here. `noteRef` is a feedback note id or its prefix.
export async function proposeTask(
  input: { teamId: TeamId; telegramUserId: number; title?: string; noteRef?: string },
  deps: ProposeTaskDeps,
): Promise<ProposeTaskResult> {
  let text = input.title?.trim() ?? "";
  if (input.noteRef && deps.feedbackRepo) {
    const notes = await deps.feedbackRepo.list(input.teamId, { status: "inbox" });
    const ref = input.noteRef.toLowerCase();
    const matches = notes.filter((n) => n.id.toLowerCase().startsWith(ref));
    // The reference itself is never the title of a task.
    if (matches.length !== 1) return { kind: "note-not-found" };
    text = matches[0]!.rawText.trim();
  }
  if (!text) return { kind: input.noteRef ? "note-not-found" : "no-title" };

  const settings = await deps.trackerSettingsRepo.get(input.teamId);
  if (!settings?.listId) return { kind: "no-list" };
  // A person who is not connected is told now, not after confirming.
  await deps.taskTracker.currentUser(input.telegramUserId);

  const title = text.split("\n", 1)[0]!.slice(0, TITLE_MAX).trim();
  return {
    kind: "ok",
    slots: {
      taskTitle: title,
      ...(title === text ? {} : { taskDescription: text }),
      listId: settings.listId,
      listName: settings.listName ?? settings.listId,
    },
  };
}
