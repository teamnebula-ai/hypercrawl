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
 * The injected page-side script builds the overlay with createElement + textContent
 * + element properties (NOT innerHTML), so there is no HTML-injection surface even
 * though a mark's accessible name flows through as the box `title`. The scripts are
 * pure strings, unit-tested with no browser; `captureWithMarks` drives the
 * low-level DriverPage seam (evaluate + screenshotPng) and is tested with a fake.
 */

import type { Mark } from "./som.js";

/** Stable id for the injected overlay container so it can be removed cleanly. */
export const SOM_OVERLAY_ID = "hc-som-overlay";

/** The per-mark data embedded into the page-side script (plain, JSON-safe values). */
interface OverlayMarkData {
  mark: number;
  left: number;
  top: number;
  width: number;
  height: number;
  label: string;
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

/**
 * A page-side script (string) that draws the overlay, to be run through the
 * driver's `evaluate`. It embeds the marks as JSON data and builds each box +
 * numbered badge via createElement — the mark number is set with textContent and
 * the accessible name with the `title` property, so NO markup is ever parsed (no
 * XSS surface). `pointer-events: none` keeps the overlay from intercepting a later
 * click; a max z-index keeps it above page chrome. An empty mark list still
 * appends an (empty) container so removal is symmetric.
 */
export function buildSomOverlayScript(marks: Mark[]): string {
  const data: OverlayMarkData[] = toOverlayData(marks);
  return (
    `(() => {` +
    `const marks = ${JSON.stringify(data)};` +
    `const c = document.createElement('div');` +
    `c.id = ${JSON.stringify(SOM_OVERLAY_ID)};` +
    `c.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';` +
    `for (const m of marks) {` +
    `const box = document.createElement('div');` +
    `box.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;box-sizing:border-box;border:2px solid #ff007f;left:'+m.left+'px;top:'+m.top+'px;width:'+m.width+'px;height:'+m.height+'px;';` +
    `box.title = m.label;` +
    `const badge = document.createElement('div');` +
    `badge.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;background:#ff007f;color:#fff;font:bold 12px/16px monospace;padding:0 3px;left:'+m.left+'px;top:'+Math.max(0, m.top - 16)+'px;';` +
    `badge.textContent = String(m.mark);` +
    `c.appendChild(box); c.appendChild(badge);` +
    `}` +
    `document.body.appendChild(c);` +
    `})();`
  );
}

/** A page-side script (string) that removes the injected overlay after the shot. */
export function removeSomOverlayScript(): string {
  return `(() => { const el = document.getElementById(${JSON.stringify(SOM_OVERLAY_ID)}); if (el) el.remove(); })();`;
}

/** The low-level page seam the compositor needs (a subset of core's DriverPage). */
export interface OverlayPage {
  evaluate(fn: string): Promise<unknown>;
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
  await page.evaluate(buildSomOverlayScript(marks));
  try {
    return await page.screenshotPng();
  } finally {
    await page.evaluate(removeSomOverlayScript());
  }
}
