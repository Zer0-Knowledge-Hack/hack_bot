// Which feedback notes a person means, from what they said and the message they
// replied to. Pure: the classifier only describes the reference, and this
// decides what it points to.

import type { FeedbackNote } from "../entities";
import { normalizeHackathonQuery as normalize } from "./hackathon-match";
import type { NlSlots } from "./intents";

// The inbox lists the first 6 characters of an id, so anything shorter is not
// a reference to one note.
const MIN_REF_LENGTH = 6;
// How the bot writes a note id in its own messages.
const LISTED_ID = /\(([0-9a-f]{6})\)/g;
// A shorter message could be part of any note.
const MIN_ORIGINAL_LENGTH = 8;
// Compared by their start, so "guardado" finds "guardar".
const STEM_LENGTH = 5;
const FILLER = new Set(
  "del las los que con por para una uno unos unas esa ese eso esta este esto nota notas bug bugs feedback observacion sobre habla dice era archiva archivar".split(" "),
);

export type NoteSelection =
  // Pointed at by its id or by replying to it.
  | { kind: "exact"; notes: FeedbackNote[] }
  // Understood from the words: to be confirmed before acting.
  | { kind: "inferred"; notes: FeedbackNote[] }
  | { kind: "ambiguous"; notes: FeedbackNote[] }
  | { kind: "unknown-ref"; ref: string }
  | { kind: "no-match"; query: string }
  | { kind: "unspecified" };

export interface NoteSelectionInput {
  // Every pending note of the team: what an id or a reply can point to.
  pending: FeedbackNote[];
  // The ones listed where the person is speaking (a topic can cover one repo).
  scoped: FeedbackNote[];
  slots: Pick<NlSlots, "noteIds" | "noteQuery" | "notePosition" | "noteScope">;
  replyText: string | null;
}

function byRef(notes: FeedbackNote[], ref: string): FeedbackNote | null {
  const wanted = ref.toLowerCase();
  if (wanted.length < MIN_REF_LENGTH) return null;
  const matches = notes.filter((n) => n.id.toLowerCase().startsWith(wanted));
  return matches.length === 1 ? matches[0]! : null;
}

const unique = (notes: FeedbackNote[]) => [...new Set(notes)];

// The notes a replied message is about, in the order it shows them.
function fromReply(notes: FeedbackNote[], replyText: string): { notes: FeedbackNote[]; goneRef: string | null } {
  const refs = [...replyText.matchAll(LISTED_ID)].map((match) => match[1]!);
  if (refs.length > 0) {
    const found = unique(refs.map((ref) => byRef(notes, ref)).filter((n) => n !== null));
    return { notes: found, goneRef: found.length === 0 ? refs[0]! : null };
  }
  const said = normalize(replyText);
  const originals = notes.filter((n) => {
    const text = normalize(n.rawText);
    return text.length >= MIN_ORIGINAL_LENGTH && said.includes(text);
  });
  return { notes: originals, goneRef: null };
}

// The notes sharing the most words with the description, at least half of them.
function byDescription(notes: FeedbackNote[], query: string): FeedbackNote[] {
  const stems = normalize(query)
    .split(" ")
    .filter((word) => word.length > 2 && !FILLER.has(word))
    .map((word) => word.slice(0, STEM_LENGTH));
  if (stems.length === 0) return [];
  const scored = notes.map((note) => {
    const words = normalize(note.rawText).split(" ");
    return { note, hits: stems.filter((stem) => words.some((word) => word.startsWith(stem))).length };
  });
  const top = Math.max(0, ...scored.map((row) => row.hits));
  return top * 2 < stems.length ? [] : scored.filter((row) => row.hits === top).map((row) => row.note);
}

export function selectNotes({ pending, scoped, slots, replyText }: NoteSelectionInput): NoteSelection {
  if (slots.noteIds?.length) {
    const notes: FeedbackNote[] = [];
    for (const ref of slots.noteIds) {
      const note = byRef(pending, ref);
      if (!note) return { kind: "unknown-ref", ref };
      notes.push(note);
    }
    return { kind: "exact", notes: unique(notes) };
  }

  const reply = replyText ? fromReply(pending, replyText) : { notes: [], goneRef: null };
  // Replying to a list narrows the search to what it shows.
  const pool = reply.notes.length > 1 ? reply.notes : scoped;

  const described = slots.noteQuery ? byDescription(pool, slots.noteQuery) : [];
  const [only] = reply.notes;
  if (only && reply.notes.length === 1 && (described.length === 0 || described.includes(only))) {
    return { kind: "exact", notes: [only] };
  }
  if (described.length > 0) return { kind: described.length === 1 ? "inferred" : "ambiguous", notes: described };
  if (reply.goneRef) return { kind: "unknown-ref", ref: reply.goneRef };
  if (slots.noteQuery) return { kind: "no-match", query: slots.noteQuery };

  if (slots.notePosition !== undefined) {
    const note = pool.at(slots.notePosition > 0 ? slots.notePosition - 1 : slots.notePosition);
    return note ? { kind: "inferred", notes: [note] } : { kind: "unspecified" };
  }
  // "All" has to be said, or shown by the list replied to.
  if (pool.length > 0 && (slots.noteScope === "all" || pool === reply.notes || pool.length === 1)) {
    return { kind: "inferred", notes: pool };
  }
  return { kind: "unspecified" };
}
