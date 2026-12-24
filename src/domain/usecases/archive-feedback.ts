import type { FeedbackNote, FeedbackStatus } from "../entities";
import type { TeamId } from "../ids";
import type { FeedbackRepo, Logger } from "../ports";

export interface ArchiveFeedbackInput {
  teamId: TeamId;
  noteIds: string[];
  targetStatus?: FeedbackStatus;
}

export interface ArchiveFeedbackDeps {
  feedbackRepo: FeedbackRepo;
  logger: Logger;
}

// The inbox lists the first 6 characters of an id, so anything shorter is not
// a reference to one note.
const MIN_REF_LENGTH = 6;

// Resolves note ids or their prefixes. All or nothing: a reference that does
// not name exactly one note is returned instead of the ids.
export function resolveNoteRefs(
  notes: FeedbackNote[],
  refs: string[],
): { ok: true; noteIds: string[] } | { ok: false; ref: string } {
  const noteIds = new Set<string>();
  for (const ref of refs) {
    const wanted = ref.toLowerCase();
    const matches =
      wanted.length < MIN_REF_LENGTH ? [] : notes.filter((n) => n.id.toLowerCase().startsWith(wanted));
    if (matches.length !== 1) return { ok: false, ref };
    noteIds.add(matches[0]!.id);
  }
  return { ok: true, noteIds: [...noteIds] };
}

export async function archiveFeedback(
  input: ArchiveFeedbackInput,
  deps: ArchiveFeedbackDeps,
): Promise<{ updatedCount: number }> {
  if (input.noteIds.length === 0) {
    return { updatedCount: 0 };
  }

  const status = input.targetStatus ?? "triaged";
  const updatedCount = await deps.feedbackRepo.updateStatus(input.teamId, input.noteIds, status);

  deps.logger.log({
    event: "feedback-archived",
    teamId: input.teamId,
    outcome: "ok",
  });

  return { updatedCount };
}
