/**
 * @hypercrawl/agent — som.ts
 *
 * Set-of-marks (SoM): project a page's interactive elements onto NUMBERED marks
 * so a vision model can act by mark number instead of guessing pixel
 * coordinates — the middle rung between the DOM agent (rung 3) and pure
 * computer-use vision (rung 5). This is the pure geometry/labeling layer (no
 * browser, no image rendering):
 *
 *   - buildMarks(elements): elements-with-boxes → numbered marks (mark, ref,
 *     box, label). Elements without a positive-area box are dropped.
 *   - resolveMark(marks, n): a chosen mark number → its element ref (or null),
 *     so a model that picks "[3]" acts on the right element via the driver.
 *   - marksLegend(marks): a compact text legend for the model prompt.
 *   - ZERO markable elements (a canvas app with no boxable interactive elements)
 *     → empty list, the signal for the caller to fall through to pure vision.
 *
 * The overlay renderer (drawing the numbered boxes on the screenshot PNG) and
 * the SoM agent step consume this; kept separate so the geometry is unit-tested
 * with no image rendering. The boxes come from ElementRef's x/y (center) + w/h,
 * which the driver now keeps instead of discarding (finding F4).
 */

import type { ElementRef } from "@hypercrawl/browser";

/** A mark's bounding box: top-left corner + size, in CSS pixels. */
export interface MarkBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface Mark {
  /** 1-based mark number shown on the overlay and picked by the model. */
  mark: number;
  /** The element ref this mark maps back to (for driver actions). */
  ref: string;
  /** The element's bounding box, reconstructed from its center + size. */
  box: MarkBox;
  /** Short label (role + name) for the overlay legend / prompt. */
  label: string;
}

/**
 * Reconstruct an element's box from its center (x/y) + size (w/h). Returns null
 * when the element has no center or a non-positive area — such elements can't be
 * marked (nothing to draw / click reliably).
 */
function boxOf(el: ElementRef): MarkBox | null {
  if (el.x === undefined || el.y === undefined) return null;
  const width = el.w ?? 0;
  const height = el.h ?? 0;
  if (width <= 0 || height <= 0) return null;
  return { left: el.x - width / 2, top: el.y - height / 2, width, height };
}

function labelOf(el: ElementRef): string {
  const name = el.name.trim();
  return name ? `${el.role}: ${name}` : el.role;
}

/**
 * Project markable elements onto numbered marks (1-based, in element order).
 * Elements without a positive-area box are skipped. An EMPTY result means there
 * is nothing to mark — the caller should fall through to pure vision (rung 5).
 */
export function buildMarks(elements: ElementRef[]): Mark[] {
  const marks: Mark[] = [];
  let n = 0;
  for (const el of elements) {
    const box = boxOf(el);
    if (!box) continue;
    n += 1;
    marks.push({ mark: n, ref: el.ref, box, label: labelOf(el) });
  }
  return marks;
}

/** The element ref for a chosen mark number, or null when out of range. */
export function resolveMark(marks: Mark[], mark: number): string | null {
  const found = marks.find((m) => m.mark === mark);
  return found ? found.ref : null;
}

/**
 * A compact text legend for the model prompt — one line per mark:
 * "[N] role: name @ (left,top WxH)". The model reads the marked screenshot and
 * replies with a mark number; resolveMark turns it back into an element ref.
 */
export function marksLegend(marks: Mark[]): string {
  return marks
    .map((m) => {
      const b = m.box;
      const geom = `(${Math.round(b.left)},${Math.round(b.top)} ${Math.round(b.width)}x${Math.round(b.height)})`;
      return `[${m.mark}] ${m.label} @ ${geom}`;
    })
    .join("\n");
}
