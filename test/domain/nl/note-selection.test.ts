import { describe, expect, it } from "vitest";
import type { FeedbackNote } from "../../../src/domain/entities";
import { asMembershipId, asTeamId } from "../../../src/domain/ids";
import type { NlSlots } from "../../../src/domain/nl/intents";
import { selectNotes } from "../../../src/domain/nl/note-selection";

const note = (id: string, rawText: string): FeedbackNote => ({
  id,
  teamId: asTeamId("t"),
  authorMembershipId: asMembershipId("m"),
  repoHint: null,
  rawText,
  sourceType: "text",
  status: "inbox",
  createdAt: 0,
  updatedAt: 0,
});

const SAVE = note("a1b2c3d4-1", "El botón de guardar no responde");
const LOGIN = note("c0ffee00-2", "El login falla en Safari");
const DARK = note("dddddd00-3", "El login se ve mal en modo oscuro");
const all = [SAVE, LOGIN, DARK];
const list = "📥 Observaciones pendientes (2):\n• (c0ffee) 24 dic: El login falla\n• (a1b2c3) 24 dic: El botón";

const pick = (slots: NlSlots, replyText: string | null = null, notes = all, fromBot = true) => {
  const reply = replyText === null ? null : { text: replyText, fromBot };
  const result = selectNotes({ pending: notes, scoped: notes, slots, reply });
  return "notes" in result ? [result.kind, ...result.notes.map((n) => n.id)] : [result.kind];
};

describe("selectNotes", () => {
  it("takes 'this' from the message replied to", () => {
    expect(pick({}, "✅ Nota guardada en el buzón (a1b2c3).")).toEqual(["exact", SAVE.id]);
    expect(pick({}, "✅ Nota guardada en el buzón para puls3 (a1b2c3).")).toEqual(["exact", SAVE.id]);
    // One quoted line of a list.
    expect(pick({}, "• (a1b2c3) 24 dic: El botón")).toEqual(["exact", SAVE.id]);
  });

  it("confirms a note matched by its text, which may only be part of the message", () => {
    expect(pick({}, "@bot anotá: el boton de guardar no responde", all, false)).toEqual(["inferred", SAVE.id]);
    const short = note("eeeeee00-4", "no carga");
    expect(pick({}, "el panel no carga el mapa", [short, LOGIN], false)).toEqual(["inferred", short.id]);
  });

  it("reads ids only from the bot's messages, where the bot writes them", () => {
    expect(pick({}, "✅ Nota guardada en el buzón (a1b2c3).", all, false)).toEqual(["unspecified"]);
    expect(pick({}, "mirá el commit (a1b2c3)", all, false)).toEqual(["unspecified"]);
    expect(pick({}, "Resumen: falla desde el commit (a1b2c3).")).toEqual(["unspecified"]);
    // A color or a commit in the original message does not hide the note.
    const color = note("eeeeee00-4", "el fondo (ffffff) no se ve");
    expect(pick({}, "anotá: el fondo (ffffff) no se ve", [color, LOGIN], false)).toEqual(["inferred", color.id]);
    // Nor does one inside the text of a listed note.
    expect(pick({}, "• (c0ffee) 24 dic: falla desde (a1b2c3)")).toEqual(["exact", LOGIN.id]);
  });

  it("confirms the only note left of a list", () => {
    expect(pick({}, list, [SAVE, DARK])).toEqual(["inferred", SAVE.id]);
  });

  it("keeps to the listed notes when replying to a list", () => {
    expect(pick({}, list)).toEqual(["inferred", LOGIN.id, SAVE.id]);
    expect(pick({ noteScope: "all" }, list)).toEqual(["inferred", LOGIN.id, SAVE.id]);
    expect(pick({ noteQuery: "login" }, list)).toEqual(["inferred", LOGIN.id]);
    expect(pick({ notePosition: 2 }, list)).toEqual(["inferred", SAVE.id]);
  });

  it("finds a note by what it is about", () => {
    expect(pick({ noteQuery: "la del botón de guardado" })).toEqual(["inferred", SAVE.id]);
    expect(pick({ noteQuery: "el login en modo oscuro" })).toEqual(["inferred", DARK.id]);
    expect(pick({ noteQuery: "login" })).toEqual(["ambiguous", LOGIN.id, DARK.id]);
    expect(pick({ noteQuery: "pagos" })).toEqual(["no-match"]);
  });

  it("trusts the reply when the description matches nothing", () => {
    expect(pick({ noteQuery: "esta nota" }, "✅ Nota guardada en el buzón (a1b2c3).")).toEqual(["exact", SAVE.id]);
  });

  it("confirms when the reply and the words disagree", () => {
    const saved = "✅ Nota guardada en el buzón (a1b2c3).";
    expect(pick({ noteQuery: "pagos" }, saved)).toEqual(["inferred", SAVE.id]);
    expect(pick({ notePosition: 2 }, saved)).toEqual(["inferred", SAVE.id]);
  });

  it("confirms when asked for all while replying to one note", () => {
    expect(pick({ noteScope: "all" }, "✅ Nota guardada en el buzón (a1b2c3).")).toEqual(["inferred", SAVE.id]);
  });

  it("counts positions over the notes a list shows, even if some are gone", () => {
    const stale = "📥 Observaciones pendientes (3):\n• (eeeeee) 24 dic: Ya no está\n• (c0ffee) 24 dic: El login\n• (a1b2c3) 24 dic: El botón";
    expect(pick({ notePosition: 2 }, stale)).toEqual(["inferred", LOGIN.id]);
    expect(pick({ notePosition: -1 }, stale)).toEqual(["inferred", SAVE.id]);
    expect(pick({ notePosition: 9 }, stale)).toEqual(["unspecified"]);
    // The note in that place is gone: no other one takes its place.
    const gone = (notes: FeedbackNote[], notePosition: number) =>
      selectNotes({ pending: notes, scoped: notes, slots: { notePosition }, reply: { text: stale, fromBot: true } });
    expect(gone(all, 1)).toEqual({ kind: "unknown-ref", ref: "eeeeee" });
    expect(gone([SAVE], 2)).toEqual({ kind: "unknown-ref", ref: "c0ffee" });
    expect(gone([DARK], 3)).toEqual({ kind: "unknown-ref", ref: "a1b2c3" });
  });

  it("treats a description made only of filler words as none", () => {
    expect(pick({ noteQuery: "esta nota" }, null, [LOGIN])).toEqual(["inferred", LOGIN.id]);
    expect(pick({ noteQuery: "el bug" }, null, [LOGIN])).toEqual(["inferred", LOGIN.id]);
    expect(pick({ noteQuery: "esta nota" })).toEqual(["unspecified"]);
    expect(pick({ noteQuery: "la nota", notePosition: 2 })).toEqual(["inferred", LOGIN.id]);
  });

  it("finds a note by a two-letter word, only when it is a whole word", () => {
    const ui = note("eeeeee00-4", "La UI parpadea");
    const quiz = note("ffffff00-5", "El uinput del quiz falla");
    expect(pick({ noteQuery: "la de UI" }, null, [ui, quiz])).toEqual(["inferred", ui.id]);
    expect(pick({ noteQuery: "la de QA" }, null, [ui, quiz])).toEqual(["no-match"]);
  });

  it("finds a note by its place in the list", () => {
    expect(pick({ notePosition: 1 })).toEqual(["inferred", SAVE.id]);
    expect(pick({ notePosition: -1 })).toEqual(["inferred", DARK.id]);
    expect(pick({ notePosition: 9 })).toEqual(["unspecified"]);
  });

  it("takes every note only when asked for all", () => {
    expect(pick({ noteScope: "all" })).toEqual(["inferred", ...all.map((n) => n.id)]);
    expect(pick({})).toEqual(["unspecified"]);
  });

  it("assumes the only pending note", () => {
    expect(pick({}, null, [LOGIN])).toEqual(["inferred", LOGIN.id]);
  });

  it("does not reach for another note when the one replied to is gone", () => {
    expect(pick({}, "✅ Nota guardada en el buzón (eeeeee).", [LOGIN])).toEqual(["unknown-ref"]);
    expect(pick({ noteScope: "all" }, "✅ Nota guardada en el buzón (eeeeee).")).toEqual(["unknown-ref"]);
  });

  it("gives an explicit id priority", () => {
    expect(pick({ noteIds: ["c0ffee"] }, "✅ Nota guardada en el buzón (a1b2c3).")).toEqual(["exact", LOGIN.id]);
  });
});
