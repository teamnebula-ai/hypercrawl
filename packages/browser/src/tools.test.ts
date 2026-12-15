import { describe, expect, it } from "vitest";
import { z } from "zod";
import { validateToolInput } from "./tools.js";

/**
 * Pure-logic tests for the per-tool zod validators (no browser).
 *
 * The HYBRID action model lets click/type be targeted by ref / selector / role /
 * text / x+y. The crucial asymmetry: for `type`, `text` is the VALUE being typed,
 * NOT a way to locate the field — so a text-only `type` carries no real locator
 * and must be rejected (the driver's resolve would otherwise fall through to
 * getByText(value), hunting for an element whose visible text equals what we meant
 * to type). For `click`, `text` IS a legitimate locator (role+text / getByText).
 */
describe("validateToolInput target refinement", () => {
  it("rejects a type call whose only field is text (text is the typed value, not a locator)", () => {
    expect(() => validateToolInput("type", { text: "widgets" })).toThrow(z.ZodError);
  });

  it("accepts a type call with a real locator alongside text", () => {
    expect(() => validateToolInput("type", { text: "widgets", ref: "e2" })).not.toThrow();
    expect(() => validateToolInput("type", { text: "widgets", selector: "#q" })).not.toThrow();
    expect(() => validateToolInput("type", { text: "widgets", role: "textbox" })).not.toThrow();
    expect(() =>
      validateToolInput("type", { text: "widgets", x: 10, y: 20 }),
    ).not.toThrow();
  });

  it("still requires text on a type call (it is the value to type)", () => {
    // No `text` at all -> base schema (z.string()) fails before the refinement.
    expect(() => validateToolInput("type", { ref: "e2" })).toThrow(z.ZodError);
  });

  it("keeps text as a valid standalone locator for click", () => {
    // For click, text alone is fine (getByText / role+text), unlike type.
    expect(() => validateToolInput("click", { text: "Submit" })).not.toThrow();
    expect(() => validateToolInput("click", { role: "button", text: "Submit" })).not.toThrow();
  });

  it("rejects a click with no target at all", () => {
    expect(() => validateToolInput("click", {})).toThrow(z.ZodError);
  });
});
