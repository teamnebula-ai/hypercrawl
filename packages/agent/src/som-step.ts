/**
 * @hypercrawl/agent — som-step.ts
 *
 * Set-of-marks (SoM) agent STEP — rung 4 of the browse-and-act ladder, the
 * middle rung between the DOM agent (rung 3) and pure computer-use vision
 * (rung 5). The DOM agent targets elements by ref/selector; pure vision guesses
 * pixel coordinates from a raw screenshot. SoM sits in between: it overlays the
 * page's interactive elements with NUMBERED marks and asks the model to pick a
 * mark number. The model still "sees" the page, but it acts by choosing an
 * integer off a legend instead of hallucinating an (x,y) — far more reliable
 * than raw coordinate-picking, and it works when the DOM snapshot is too messy
 * or ambiguous to target directly.
 *
 * This module is the PURE step logic built on the SoM geometry primitive
 * (som.ts). It has no real model and no browser — the model call is injected as
 * a `SomTransport`, so the whole rung is unit-testable with a scripted reply and
 * no network:
 *
 *   1. buildMarks(elements)         — project markable elements to numbered marks.
 *   2. (no marks?)                  — fall through to pure vision (rung 5).
 *   3. transport({ legend, image }) — hand the model the mark legend (+ optional
 *                                     marked screenshot); it replies with a number.
 *   4. parseMarkReply(reply)        — extract the chosen mark integer, tolerantly.
 *   5. resolveMark(marks, n)        — map the mark back to a driver-usable ref.
 *
 * A missing/garbled/out-of-range choice also falls through (reason
 * "no_valid_mark") so the caller can retry at a lower rung rather than act on a
 * bad target. The step NEVER throws for a bad model reply — parsing is total.
 *
 * OUT OF SCOPE (by design): the actual PNG box-compositing that draws the
 * numbered boxes onto the screenshot. That belongs in a separate compositor so
 * this rung carries no image dependency. `markDrawInstructions` below is the
 * seam: it emits the per-mark {mark, box, label} draw list a compositor consumes
 * (each `box` is the CSS-pixel rect from som.ts). See the TODO on that function.
 */

import type { ElementRef } from "./types.js";
import type { Mark, MarkBox } from "./som.js";
import { buildMarks, resolveMark, marksLegend } from "./som.js";

/**
 * The injected model call for one SoM step. Given the mark legend (and, when a
 * marked screenshot is available, its base64 PNG), it returns the model's RAW
 * reply — expected to be a mark number, but parsed tolerantly by
 * parseMarkReply. Kept as a plain function type (not the full AgentModel seam)
 * so the rung is trivial to drive from a test with a scripted string.
 */
export type SomTransport = (input: {
  legend: string;
  imageBase64?: string;
}) => Promise<string>;

/**
 * The outcome of one SoM step:
 *  - "action"      — the model picked a valid mark; `ref` is the element to act
 *                    on (via the driver) and `mark` is the number it chose.
 *  - "fallthrough" — nothing to act on; `reason` tells the caller why so it can
 *                    drop to pure vision ("no_markable_elements") or retry
 *                    ("no_valid_mark" — reply unparseable or out of range).
 */
export type SomStepResult =
  | { kind: "action"; ref: string; mark: number }
  | { kind: "fallthrough"; reason: string };

/**
 * Draw instruction for a single numbered mark — the compositor's input contract.
 * Deliberately image-library-agnostic: just the mark number, the CSS-pixel box
 * to outline, and the label to render. A PNG compositor turns these into drawn
 * boxes + badges on the screenshot.
 */
export interface MarkDrawInstruction {
  /** 1-based mark number to render as the badge. */
  mark: number;
  /** CSS-pixel rect (left/top/width/height) to outline on the screenshot. */
  box: MarkBox;
  /** Short label (role + name) for the badge/legend. */
  label: string;
}

/**
 * Strip a Markdown code fence (```lang ... ``` or ``` ... ```) or inline
 * backticks from a model reply, returning the inner content. Models often wrap
 * a bare answer in a fence; parseMarkReply peels it before reading the number.
 * Returns the input trimmed when there is no fence.
 */
function stripFences(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("```") && trimmed.endsWith("```")) {
    const bodyStart = trimmed.indexOf("\n", 3);
    if (bodyStart !== -1) {
      return trimmed.slice(bodyStart + 1, -3).trim();
    }
  }

  let leadingTicks = 0;
  while (trimmed[leadingTicks] === "`") leadingTicks += 1;
  if (leadingTicks > 0) {
    let trailingStart = trimmed.length;
    while (trailingStart > leadingTicks && trimmed[trailingStart - 1] === "`") {
      trailingStart -= 1;
    }
    if (trimmed.length - trailingStart === leadingTicks) {
      return trimmed.slice(leadingTicks, trailingStart).trim();
    }
  }
  return trimmed;
}

/**
 * Parse a model reply into the chosen mark number, tolerantly and totally
 * (NEVER throws). Accepts:
 *   - a bare integer, possibly decorated: "2", "2.", "mark 2"
 *   - a JSON object naming the mark: {"mark": 2}
 * Code fences and surrounding backticks are stripped first. Returns the integer,
 * or null when no mark can be read (e.g. "banana"). Out-of-range validity is the
 * caller's job (resolveMark) — this only extracts the number.
 */
export function parseMarkReply(raw: string): number | null {
  if (typeof raw !== "string") return null;
  const s = stripFences(raw);
  if (!s) return null;

  // Structured reply: {"mark": 2}. JSON.parse throws on non-JSON — swallow it
  // and fall through to the bare-integer scan.
  try {
    const parsed: unknown = JSON.parse(s);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const v = (parsed as Record<string, unknown>).mark;
      if (typeof v === "number" && Number.isInteger(v)) return v;
      if (typeof v === "string") {
        const fromStr = v.match(/\d+/);
        if (fromStr) return Number.parseInt(fromStr[0], 10);
      }
    }
  } catch {
    // not JSON — fall through
  }

  // Bare integer anywhere in the text: "mark 2", "2.", "2".
  const m = s.match(/\d+/);
  if (m) return Number.parseInt(m[0], 10);
  return null;
}

/**
 * Emit the per-mark draw instructions a screenshot compositor consumes to paint
 * the numbered boxes. Pure and dependency-free — it just reshapes each Mark into
 * {mark, box, label}. The step logic does not need this to run; it exists so the
 * compositor has a stable, image-library-agnostic contract.
 *
 * TODO(compositor): a PNG box-compositor (e.g. in a `som-overlay.ts` backed by
 * sharp / canvas / resvg) consumes this array to outline each `box` and stamp
 * its `mark` badge onto the screenshot, producing the marked image that feeds
 * `runSomStep`'s `opts.imageBase64`. Deliberately kept out of this module so the
 * rung carries no heavy image dependency.
 */
export function markDrawInstructions(marks: Mark[]): MarkDrawInstruction[] {
  return marks.map((m) => ({ mark: m.mark, box: m.box, label: m.label }));
}

/**
 * Run one set-of-marks step over a page's interactive elements.
 *
 * Builds the numbered marks; if NOTHING is markable (e.g. a canvas app with no
 * boxable elements) it returns a fall-through with reason "no_markable_elements"
 * — the signal to drop to pure vision (rung 5). Otherwise it hands the model the
 * mark legend (plus the optional marked screenshot), parses the reply into a
 * mark number, and resolves it to an element ref. A valid choice yields an
 * "action" result carrying the ref + mark; an unparseable or out-of-range choice
 * yields a fall-through with reason "no_valid_mark". The transport is injected,
 * so this is fully deterministic and network-free under test.
 */
export async function runSomStep(
  elements: ElementRef[],
  transport: SomTransport,
  opts?: { imageBase64?: string },
): Promise<SomStepResult> {
  const marks = buildMarks(elements);
  if (marks.length === 0) {
    return { kind: "fallthrough", reason: "no_markable_elements" };
  }

  const reply = await transport({
    legend: marksLegend(marks),
    imageBase64: opts?.imageBase64,
  });

  const n = parseMarkReply(reply);
  const ref = n === null ? null : resolveMark(marks, n);
  if (n === null || ref === null) {
    return { kind: "fallthrough", reason: "no_valid_mark" };
  }
  return { kind: "action", ref, mark: n };
}
