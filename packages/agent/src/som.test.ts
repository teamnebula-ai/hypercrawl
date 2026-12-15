/**
 * @hypercrawl/agent — som.test.ts
 *
 * Pure set-of-marks geometry (no browser, no image). Covers box reconstruction
 * from center + size, numbering in element order, dropping unmarkable elements
 * (missing center / zero-area) — including the zero-marks case that signals a
 * fall-through to pure vision — plus mark→ref resolution and the prompt legend.
 */

import { describe, it, expect } from "vitest";
import { buildMarks, resolveMark, marksLegend } from "./som.js";
import type { ElementRef } from "@hypercrawl/browser";

/** A markable element centered at (x,y) with size w×h. */
function el(ref: string, over: Partial<ElementRef> = {}): ElementRef {
  return {
    ref,
    role: "button",
    name: "Go",
    x: 100,
    y: 50,
    w: 40,
    h: 20,
    ...over,
  };
}

describe("buildMarks", () => {
  it("reconstructs the box from center + size and numbers 1-based in order", () => {
    const marks = buildMarks([el("e1"), el("e2", { x: 200, y: 80, w: 60, h: 30 })]);
    expect(marks).toHaveLength(2);
    expect(marks[0]).toEqual({
      mark: 1,
      ref: "e1",
      box: { left: 80, top: 40, width: 40, height: 20 }, // 100-20, 50-10
      label: "button: Go",
    });
    expect(marks[1]).toMatchObject({
      mark: 2,
      ref: "e2",
      box: { left: 170, top: 65, width: 60, height: 30 },
    });
  });

  it("labels role-only when the element has no accessible name", () => {
    const marks = buildMarks([el("e1", { role: "link", name: "  " })]);
    expect(marks[0]!.label).toBe("link");
  });

  it("skips elements with no center", () => {
    const marks = buildMarks([el("e1", { x: undefined, y: undefined }), el("e2")]);
    expect(marks).toHaveLength(1);
    expect(marks[0]!.ref).toBe("e2");
    expect(marks[0]!.mark).toBe(1); // numbering is over MARKABLE elements only
  });

  it("skips zero-area elements (missing or non-positive w/h)", () => {
    const marks = buildMarks([
      el("e1", { w: 0 }),
      el("e2", { h: 0 }),
      el("e3", { w: undefined, h: undefined }),
      el("e4"),
    ]);
    expect(marks.map((m) => m.ref)).toEqual(["e4"]);
  });

  it("returns an empty list when nothing is markable (fall through to vision)", () => {
    const marks = buildMarks([el("e1", { w: 0 }), el("e2", { x: undefined, y: undefined })]);
    expect(marks).toEqual([]);
  });
});

describe("resolveMark", () => {
  it("maps a chosen mark number back to its element ref", () => {
    const marks = buildMarks([el("e1"), el("e2", { x: 200 })]);
    expect(resolveMark(marks, 1)).toBe("e1");
    expect(resolveMark(marks, 2)).toBe("e2");
  });

  it("returns null for an out-of-range mark", () => {
    const marks = buildMarks([el("e1")]);
    expect(resolveMark(marks, 2)).toBeNull();
    expect(resolveMark(marks, 0)).toBeNull();
  });
});

describe("marksLegend", () => {
  it("renders one line per mark with label + geometry", () => {
    const marks = buildMarks([el("e1"), el("e2", { role: "textbox", name: "Email", x: 200, y: 80, w: 60, h: 30 })]);
    const legend = marksLegend(marks);
    expect(legend).toBe(
      "[1] button: Go @ (80,40 40x20)\n[2] textbox: Email @ (170,65 60x30)",
    );
  });

  it("is empty for zero marks", () => {
    expect(marksLegend([])).toBe("");
  });
});
