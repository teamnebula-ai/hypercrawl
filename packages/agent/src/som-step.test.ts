/**
 * @hypercrawl/agent — som-step.test.ts
 *
 * The set-of-marks agent STEP (rung 4), driven with an INJECTED transport and no
 * network. Covers the three step outcomes — action on a chosen mark, the
 * no-markable-elements fall-through (signal to drop to pure vision), and the
 * no-valid-mark fall-through (garbled / out-of-range reply) — plus the tolerant
 * parseMarkReply parser (bare int, decorated int, code fence, JSON object, junk)
 * and the compositor's draw-instruction seam.
 */

import { describe, it, expect } from "vitest";
import { parseMarkReply, runSomStep, markDrawInstructions } from "./som-step.js";
import type { SomTransport } from "./som-step.js";
import { buildMarks } from "./som.js";
import type { ElementRef } from "./types.js";

/** A markable element centered at (x,y) with size w×h (so buildMarks yields a mark). */
function el(ref: string, over: Partial<ElementRef> = {}): ElementRef {
  return { ref, role: "button", name: "Go", x: 100, y: 50, w: 40, h: 20, ...over };
}

/** A transport that ignores its input and always returns `reply`. */
function fixedReply(reply: string): SomTransport {
  return async () => reply;
}

describe("runSomStep", () => {
  it("falls through with 'no_markable_elements' when nothing is markable", async () => {
    let called = false;
    const transport: SomTransport = async () => {
      called = true;
      return "1";
    };
    // No elements at all -> zero marks -> fall through, transport never consulted.
    const result = await runSomStep([], transport);
    expect(result).toEqual({ kind: "fallthrough", reason: "no_markable_elements" });
    expect(called).toBe(false);
  });

  it("acts on the chosen mark's ref when the model returns a bare integer", async () => {
    const elements = [el("e1"), el("e2", { x: 200, y: 80 })];
    const result = await runSomStep(elements, fixedReply("2"));
    expect(result).toEqual({ kind: "action", ref: "e2", mark: 2 });
  });

  it("acts on the first mark when the model returns a JSON object", async () => {
    const elements = [el("e1"), el("e2", { x: 200, y: 80 })];
    const result = await runSomStep(elements, fixedReply('{"mark":1}'));
    expect(result).toEqual({ kind: "action", ref: "e1", mark: 1 });
  });

  it("falls through with 'no_valid_mark' when the reply is garbage", async () => {
    const result = await runSomStep([el("e1")], fixedReply("banana"));
    expect(result).toEqual({ kind: "fallthrough", reason: "no_valid_mark" });
  });

  it("falls through with 'no_valid_mark' when the chosen mark is out of range", async () => {
    // One mark exists; model picks 9 -> resolveMark returns null -> fall through.
    const result = await runSomStep([el("e1")], fixedReply("9"));
    expect(result).toEqual({ kind: "fallthrough", reason: "no_valid_mark" });
  });

  it("passes the mark legend and screenshot through to the transport", async () => {
    const seen: { legend: string; imageBase64?: string }[] = [];
    const transport: SomTransport = async (input) => {
      seen.push(input);
      return "1";
    };
    await runSomStep([el("e1")], transport, { imageBase64: "PNGDATA" });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.imageBase64).toBe("PNGDATA");
    expect(seen[0]!.legend).toBe("[1] button: Go @ (80,40 40x20)");
  });
});

describe("parseMarkReply", () => {
  it("parses a bare integer", () => {
    expect(parseMarkReply("2")).toBe(2);
  });

  it("parses a trailing-dot integer", () => {
    expect(parseMarkReply("2.")).toBe(2);
  });

  it("parses an integer with a 'mark' prefix", () => {
    expect(parseMarkReply("mark 2")).toBe(2);
  });

  it("parses a fenced integer", () => {
    expect(parseMarkReply("```\n2\n```")).toBe(2);
  });

  it("parses a language-tagged fenced JSON object", () => {
    expect(parseMarkReply('```json\n{"mark": 3}\n```')).toBe(3);
  });

  it("parses inline-backtick-wrapped integers", () => {
    expect(parseMarkReply("`5`")).toBe(5);
  });

  it("handles long unmatched backtick runs without backtracking", () => {
    expect(parseMarkReply(`${"`".repeat(100_000)}not-a-mark`)).toBeNull();
  });

  it("parses a JSON object", () => {
    expect(parseMarkReply('{"mark":1}')).toBe(1);
  });

  it("parses a JSON object whose mark is a string", () => {
    expect(parseMarkReply('{"mark":"4"}')).toBe(4);
  });

  it("returns null for non-numeric junk", () => {
    expect(parseMarkReply("banana")).toBeNull();
  });

  it("returns null for an empty reply", () => {
    expect(parseMarkReply("")).toBeNull();
    expect(parseMarkReply("   ")).toBeNull();
  });
});

describe("markDrawInstructions", () => {
  it("reshapes marks into image-agnostic {mark, box, label} draw instructions", () => {
    const marks = buildMarks([el("e1"), el("e2", { role: "textbox", name: "Email", x: 200, y: 80, w: 60, h: 30 })]);
    expect(markDrawInstructions(marks)).toEqual([
      { mark: 1, box: { left: 80, top: 40, width: 40, height: 20 }, label: "button: Go" },
      { mark: 2, box: { left: 170, top: 65, width: 60, height: 30 }, label: "textbox: Email" },
    ]);
  });

  it("is empty when there are no marks", () => {
    expect(markDrawInstructions([])).toEqual([]);
  });
});
