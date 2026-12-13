/**
 * @hypercrawl/agent — som-overlay.ts
 *
 * The set-of-marks COMPOSITOR: draw the numbered mark boxes onto the screenshot so
 * the vision model SEES them (not just a text legend). There is no image library
 * in the tree, and there does not need to be — the compositor is the BROWSER: we
 * inject an absolutely-positioned overlay (one box + numbered badge per mark) into
 * the page, take the screenshot (the page rasterizes the overlay for us), then
 * remove it. The boxes use the marks' viewport CSS-pixel coordinates
 * (getBoundingClientRect-relative), so `position: fixed` lines them up exactly
 * with the elements the screenshot captures.
 *
 * The injected page-side function builds the overlay with createElement + textContent
 * + element properties (NOT innerHTML), so there is no HTML-injection surface even
 * though a mark's accessible name flows through as the box `title`. The scripts are
 * pure strings, unit-tested with no browser; `captureWithMarks` drives the
 * low-level DriverPage seam (evaluate + screenshotPng) and is tested with a fake.
 */

import type { Mark } from "./som.js";

/** Stable id for the injected overlay container so it can be removed cleanly. */
export const SOM_OVERLAY_ID = "hc-som-overlay";

/** The per-mark data embedded into the page-side script (plain, JSON-safe values). */
export interface OverlayMarkData {
  mark: number;
  left: number;
  top: number;
  width: number;
  height: number;
  label: string;
}

interface PageElement {
  id: string;
  title: string;
  textContent: string | null;
  style: { cssText: string };
  appendChild(child: PageElement): void;
  remove(): void;
}

interface PageDocument {
  body: PageElement;
  createElement(tag: string): PageElement;
  getElementById(id: string): PageElement | null;
}

function toOverlayData(marks: Mark[]): OverlayMarkData[] {
  return marks.map((m) => ({
    mark: m.mark,
    left: m.box.left,
    top: m.box.top,
    width: m.box.width,
    height: m.box.height,
    label: m.label,
  }));
}

export function drawSomOverlay(input: unknown): void {
  const arg = input as { id: string; marks: OverlayMarkData[] };
  const pageDocument = (globalThis as unknown as { document: PageDocument }).document;
  const c = pageDocument.createElement("div");
  c.id = arg.id;
  c.style.cssText =
    "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
  for (const m of arg.marks) {
    const box = pageDocument.createElement("div");
    box.style.cssText =
      "position:fixed;pointer-events:none;z-index:2147483647;" +
      "box-sizing:border-box;border:2px solid #ff007f;" +
      `left:${m.left}px;top:${m.top}px;width:${m.width}px;height:${m.height}px;`;
    box.title = m.label;

    const badge = pageDocument.createElement("div");
    badge.style.cssText =
      "position:fixed;pointer-events:none;z-index:2147483647;" +
      "background:#ff007f;color:#fff;font:bold 12px/16px monospace;padding:0 3px;" +
      `left:${m.left}px;top:${Math.max(0, m.top - 16)}px;`;
    badge.textContent = String(m.mark);
    c.appendChild(box);
    c.appendChild(badge);
  }
  pageDocument.body.appendChild(c);
}

export function removeSomOverlay(input: unknown): void {
  const pageDocument = (globalThis as unknown as { document: PageDocument }).document;
  pageDocument.getElementById(String(input))?.remove();
}

/** The low-level page seam the compositor needs (a subset of core's DriverPage). */
export interface OverlayPage {
  evaluate(
    fn: string | ((arg: unknown) => unknown),
    arg?: unknown,
  ): Promise<unknown>;
  screenshotPng(): Promise<Buffer>;
}

/**
 * Screenshot the page with the set-of-marks overlay drawn on it: inject the marks,
 * capture, then ALWAYS remove the overlay (even if the screenshot throws). With no
 * marks there is nothing to draw, so it returns a plain screenshot. The "image
 * compositing" is done by the browser rasterizing the injected DOM — no image
 * library required.
 */
export async function captureWithMarks(page: OverlayPage, marks: Mark[]): Promise<Buffer> {
  if (marks.length === 0) {
    return page.screenshotPng();
  }
  await page.evaluate(drawSomOverlay, {
    id: SOM_OVERLAY_ID,
    marks: toOverlayData(marks),
  });
  try {
    return await page.screenshotPng();
  } finally {
    await page.evaluate(removeSomOverlay, SOM_OVERLAY_ID);
  }
}
