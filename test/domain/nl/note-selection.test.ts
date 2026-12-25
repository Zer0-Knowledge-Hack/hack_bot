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

const pick = (slots: NlSlots, replyText: string | null = null, notes = all) => {
  const result = selectNotes({ pending: notes, scoped: notes, slots, replyText });
  return "notes" in result ? [result.kind, ...result.notes.map((n) => n.id)] : [result.kind];
};

describe("selectNotes", () => {
  it("takes 'this' from the message replied to", () => {
    expect(pick({}, "✅ Nota guardada en el buzón (a1b2c3).")).toEqual(["exact", SAVE.id]);
    // The person's own message that became the note.
    expect(pick({}, "@bot anotá: el boton de guardar no responde")).toEqual(["exact", SAVE.id]);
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
