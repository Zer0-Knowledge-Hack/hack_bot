import { describe, expect, it } from "vitest";
import { parseIntentResult, NL_CONFIDENCE_FLOOR } from "../../../src/domain/nl/intents";

describe("parseIntentResult", () => {
  it("reads how a note is referred to, and ignores malformed references", () => {
    const slotsOf = (slots: unknown) => parseIntentResult({ intent: "archive_feedback", confidence: 0.9, slots })?.slots;
    expect(slotsOf({ noteQuery: " login ", notePosition: -1, noteScope: "all" })).toEqual({
      noteQuery: "login",
      notePosition: -1,
      noteScope: "all",
    });
    expect(slotsOf({ noteQuery: " ", notePosition: 0, noteScope: "some" })).toEqual({});
    expect(slotsOf({ notePosition: 1.5 })).toEqual({});
  });

  it("accepts a single note id given as text", () => {
    expect(
      parseIntentResult({ intent: "archive_feedback", confidence: 0.9, slots: { noteIds: " a1b2c3 " } }),
    ).toMatchObject({ slots: { noteIds: ["a1b2c3"] } });
  });

  it("accepts a valid intent above the confidence floor", () => {
    expect(
      parseIntentResult({
        intent: "list_hackathons",
        confidence: NL_CONFIDENCE_FLOOR,
        slots: { slug: "meridian" },
      }),
    ).toEqual({
      intent: "list_hackathons",
      confidence: NL_CONFIDENCE_FLOOR,
      slots: { slug: "meridian" },
    });
  });

  it("maps unknown intent ids and low confidence to unknown", () => {
    expect(parseIntentResult({ intent: "nope", confidence: 0.99, slots: {} })).toMatchObject({
      intent: "unknown",
    });
    expect(parseIntentResult({ intent: "help", confidence: 0.54, slots: {} })).toMatchObject({
      intent: "unknown",
    });
  });

  it("returns null for non-object shapes", () => {
    expect(parseIntentResult(null)).toBeNull();
    expect(parseIntentResult("help")).toBeNull();
    expect(parseIntentResult([])).toBeNull();
  });
});
