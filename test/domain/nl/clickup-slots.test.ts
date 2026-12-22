import { describe, expect, it } from "vitest";
import { parseNlSlotsJson } from "../../../src/domain/nl/confirmation";
import { parseIntentResult } from "../../../src/domain/nl/intents";

describe("create_task slots", () => {
  it("never lets the classifier choose the destination list", () => {
    const result = parseIntentResult({
      intent: "create_task",
      confidence: 0.9,
      slots: { taskTitle: " Fix ", listId: "evil", listName: "x" },
    });
    expect(result?.slots).toEqual({ taskTitle: "Fix" });
  });

  it("survives persistence", () => {
    const slots = { taskTitle: "Fix", taskDescription: "Long", listId: "5", listName: "Backlog" };
    expect(parseNlSlotsJson(JSON.stringify(slots))).toEqual(slots);
  });
});
