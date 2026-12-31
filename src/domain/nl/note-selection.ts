// Which feedback notes a person means, from what they said and the message they
// replied to. Pure: the classifier only describes the reference, and this
// decides what it points to.

import type { FeedbackNote } from "../entities";
import { normalizeHackathonQuery as normalize } from "./hackathon-match";
import type { NlSlots } from "./intents";

// The inbox lists the first 6 characters of an id, so anything shorter is not
// a reference to one note.
const MIN_REF_LENGTH = 6;
// Where the bot writes a note id: at the start of a list line and at the end of
// the "note saved" message (feedbackCopy). Anywhere else it is part of a text.
const LISTED_ID = /^(?:• )?\(([0-9a-f]{6})\)/gm;
const SAVED_ID = /^✅ Nota guardada en el buzón.*\(([0-9a-f]{6})\)\.$/g;
// A shorter message could be part of any note.
const MIN_ORIGINAL_LENGTH = 8;
// Compared by their start, so "guardado" finds "guardar".
const STEM_LENGTH = 5;
const FILLER = new Set(
  "al de el en es la lo me mi no se si su te tu un ya del las los que con por para una uno unos unas esa ese eso esta este esto nota notas bug bugs feedback observacion sobre habla dice era archiva archivar".split(" "),
);

export type NoteSelection =
  // Pointed at by its id, given or shown alone in the message replied to.
  | { kind: "exact"; notes: FeedbackNote[] }
  // Understood from the words or a list: to be confirmed before acting.
  | { kind: "inferred"; notes: FeedbackNote[] }
  | { kind: "ambiguous"; notes: FeedbackNote[] }
  | { kind: "unknown-ref"; ref: string }
  | { kind: "no-match"; query: string }
  | { kind: "unspecified" };

export interface RepliedMessage {
  text: string;
  // Only the bot's own messages show note ids.
  fromBot: boolean;
}

export interface NoteSelectionInput {
  // Every pending note of the team: what an id or a reply can point to.
  pending: FeedbackNote[];
  // The ones listed where the person is speaking (a topic can cover one repo).
  scoped: FeedbackNote[];
  slots: Pick<NlSlots, "noteIds" | "noteQuery" | "notePosition" | "noteScope">;
  reply: RepliedMessage | null;
}

function byRef(notes: FeedbackNote[], ref: string): FeedbackNote | null {
  const wanted = ref.toLowerCase();
  if (wanted.length < MIN_REF_LENGTH) return null;
  const matches = notes.filter((n) => n.id.toLowerCase().startsWith(wanted));
  return matches.length === 1 ? matches[0]! : null;
}

const unique = (notes: FeedbackNote[]) => [...new Set(notes)];

interface ReplyNotes {
  notes: FeedbackNote[];
  // Every id the message shows, in order, even if its note is gone.
  refs: string[];
  // The message shows one id and nothing else to choose from.
  certain: boolean;
  goneRef: string | null;
}

// The notes a replied message is about, in the order it shows them.
function fromReply(notes: FeedbackNote[], { text: replyText, fromBot }: RepliedMessage): ReplyNotes {
  const shown = fromBot ? [...replyText.matchAll(SAVED_ID), ...replyText.matchAll(LISTED_ID)] : [];
  const refs = shown.map((match) => match[1]!);
  if (refs.length > 0) {
    const found = unique(refs.map((ref) => byRef(notes, ref)).filter((n) => n !== null));
    // Counts the ids shown, not the ones still pending: a list stays a list.
    return { notes: found, refs, certain: refs.length === 1, goneRef: found.length === 0 ? refs[0]! : null };
  }
  const said = normalize(replyText);
  const originals = notes.filter((n) => {
    const text = normalize(n.rawText);
    return text.length >= MIN_ORIGINAL_LENGTH && said.includes(text);
  });
  return { notes: originals, refs, certain: false, goneRef: null };
}

// The words of a description that say something about the note.
function stemsOf(query: string): string[] {
  return normalize(query)
    .split(" ")
    .filter((word) => word.length > 1 && !FILLER.has(word))
    .map((word) => word.slice(0, STEM_LENGTH));
}

// Two letters ("UI", "v2") start too many words, so they match whole ones.
const matchesStem = (word: string, stem: string) => (stem.length > 2 ? word.startsWith(stem) : word === stem);

// The notes sharing the most words with the description, at least half of them.
function byDescription(notes: FeedbackNote[], stems: string[]): FeedbackNote[] {
  if (stems.length === 0) return [];
  const scored = notes.map((note) => {
    const words = normalize(note.rawText).split(" ");
    return { note, hits: stems.filter((stem) => words.some((word) => matchesStem(word, stem))).length };
  });
  const top = Math.max(0, ...scored.map((row) => row.hits));
  return top * 2 < stems.length ? [] : scored.filter((row) => row.hits === top).map((row) => row.note);
}

// Positions count from 1, or from -1 backwards.
const atPosition = <T>(items: T[], position: number) => items.at(position > 0 ? position - 1 : position);

export function selectNotes({ pending, scoped, slots, reply: replied }: NoteSelectionInput): NoteSelection {
  if (slots.noteIds?.length) {
    const notes: FeedbackNote[] = [];
    for (const ref of slots.noteIds) {
      const note = byRef(pending, ref);
      if (!note) return { kind: "unknown-ref", ref };
      notes.push(note);
    }
    return { kind: "exact", notes: unique(notes) };
  }

  const reply = replied ? fromReply(pending, replied) : { notes: [], refs: [], certain: false, goneRef: null };
  // Replying to a list narrows the search to what it shows.
  const pool = reply.notes.length > 1 ? reply.notes : scoped;

  // No stems means no description: none was given, or it is only filler words.
  const stems = slots.noteQuery ? stemsOf(slots.noteQuery) : [];
  if (stems.length === 0 && slots.notePosition !== undefined && reply.refs.length > 1) {
    // A place in a list is the one the person sees, even if notes were archived since.
    const ref = atPosition(reply.refs, slots.notePosition);
    if (!ref) return { kind: "unspecified" };
    const note = byRef(pending, ref);
    return note ? { kind: "inferred", notes: [note] } : { kind: "unknown-ref", ref };
  }
  const described = byDescription(pool, stems);
  const [only] = reply.notes;
  if (only && reply.notes.length === 1 && (described.length === 0 || described.includes(only))) {
    const contradicted =
      slots.notePosition !== undefined || slots.noteScope === "all" || (stems.length > 0 && described.length === 0);
    return { kind: reply.certain && !contradicted ? "exact" : "inferred", notes: [only] };
  }
  if (described.length > 0) return { kind: described.length === 1 ? "inferred" : "ambiguous", notes: described };
  if (reply.goneRef) return { kind: "unknown-ref", ref: reply.goneRef };
  if (slots.noteQuery && stems.length > 0) return { kind: "no-match", query: slots.noteQuery };

  if (slots.notePosition !== undefined) {
    const note = atPosition(pool, slots.notePosition);
    return note ? { kind: "inferred", notes: [note] } : { kind: "unspecified" };
  }
  // "All" has to be said, or shown by the list replied to.
  if (pool.length > 0 && (slots.noteScope === "all" || pool === reply.notes || pool.length === 1)) {
    return { kind: "inferred", notes: pool };
  }
  return { kind: "unspecified" };
}
