/**
 * @hypercrawl/agent — som-rung.ts
 *
 * The runnable set-of-marks RUNG (ladder tier 4): a bounded loop that grounds a
 * vision model with NUMBERED marks. Each step reads the page's interactive
 * elements, draws the numbered overlay, screenshots the marked page, asks the
 * model to pick a mark (or finish with data), then drives the chosen element —
 * the middle rung between the DOM agent (rung 3, act by ref with no vision) and
 * pure computer-use vision (rung 5, act by raw coordinates).
 *
 * This is the ASSEMBLY that ties the previously-standalone SoM pieces (buildMarks,
 * captureWithMarks, marksLegend, resolveMark) into something that actually runs.
 * Both seams are INJECTED — the page (read elements / screenshot-with-marks /
 * click a ref) and the model (marked image + legend -> a mark or finish) — so the
 * loop is unit-tested with no browser and no model. The handler adapts a real
 * driver + a vision model onto these seams; a zero-marks or bad-mark step returns
 * `fallthrough`, the signal for acquire() to climb to pure vision (rung 5).
 */

import { buildMarks, resolveMark, marksLegend } from "./som.js";
import { captureWithMarks, type OverlayPage } from "./som-overlay.js";
import type { ElementRef } from "@hypercrawl/browser";
import { attachPartialCost } from "@hypercrawl/core";

/** The page seam the SoM rung drives: overlay/screenshot + read elements + click a ref. */
export interface SomRungPage extends OverlayPage {
  /** The current interactive elements, WITH x/y/w/h boxes (see driver.ts). */
  snapshotElements(): Promise<ElementRef[]>;
  /** Click the element identified by a ref (from a resolved mark). */
  clickRef(ref: string): Promise<void>;
}

/**
 * The model's reply to a marked screenshot: act on a mark, or finish with data.
 * `costUsd` is what this model turn cost (token usage x price), when the model
 * transport knows it; the loop sums it into the rung's spend.
 */
export type SomModelReply =
  | { kind: "act"; mark: number; costUsd?: number }
  | { kind: "finish"; data: unknown; costUsd?: number };

/** The vision model seam: given the marked screenshot + legend, decide the next move. */
export type SomModel = (input: { legend: string; imageBase64: string }) => Promise<SomModelReply>;

/** Every variant reports `usdSpent`: the summed per-step model cost (0 when unknown). */
export type SomRungResult =
  | { kind: "finished"; data: unknown; steps: number; usdSpent?: number }
  /** No markable elements / an out-of-range mark — climb to pure vision (rung 5). */
  | { kind: "fallthrough"; reason: string; steps: number; usdSpent?: number }
  /** The step (`max_steps`) or USD (`max_usd`) budget was exhausted without finishing. */
  | { kind: "blocked"; reason: string; steps: number; usdSpent?: number };

export interface SomRungConfig {
  /** Max mark-and-act steps before giving up (default 15). */
  maxSteps?: number;
  /**
   * USD cap for this rung — pass the acquire ladder's `remaining.maxUsd`. Checked
   * before every model turn: once the summed step cost reaches it the rung stops
   * with `blocked` / `max_usd`. Unset = no USD cap (the step cap still bounds it).
   */
  maxUsd?: number;
}

/**
 * Run the set-of-marks rung. Loops up to maxSteps: snapshot elements -> buildMarks
 * (no marks -> fallthrough) -> captureWithMarks -> ask the model -> finish returns
 * the data; an act resolves the mark to a ref (bad mark -> fallthrough) and clicks
 * it, then repeats. Exhausting the step budget returns `blocked`/`max_steps`; the
 * USD budget, `blocked`/`max_usd`. Never throws on the decision path; a page/model
 * error propagates to the caller (the rung runner) with the spend so far attached
 * as `err.costUsd` (see attachPartialCost), so it is still charged.
 */
export async function runSomRung(
  page: SomRungPage,
  model: SomModel,
  config: SomRungConfig = {},
): Promise<SomRungResult> {
  const maxSteps = config.maxSteps ?? 15;
  let usdSpent = 0;
  try {
    for (let steps = 1; steps <= maxSteps; steps++) {
      if (config.maxUsd !== undefined && usdSpent >= config.maxUsd) {
        return { kind: "blocked", reason: "max_usd", steps: steps - 1, usdSpent };
      }
      const elements = await page.snapshotElements();
      const marks = buildMarks(elements);
      if (marks.length === 0) {
        return { kind: "fallthrough", reason: "no_markable_elements", steps, usdSpent };
      }
      const shot = await captureWithMarks(page, marks);
      const reply = await model({ legend: marksLegend(marks), imageBase64: shot.toString("base64") });
      const stepUsd = reply.costUsd;
      if (typeof stepUsd === "number" && Number.isFinite(stepUsd) && stepUsd > 0) usdSpent += stepUsd;
      if (reply.kind === "finish") {
        return { kind: "finished", data: reply.data, steps, usdSpent };
      }
      const ref = resolveMark(marks, reply.mark);
      if (ref === null) {
        return { kind: "fallthrough", reason: "no_valid_mark", steps, usdSpent };
      }
      await page.clickRef(ref);
    }
  } catch (err) {
    throw attachPartialCost(err, usdSpent);
  }
  return { kind: "blocked", reason: "max_steps", steps: maxSteps, usdSpent };
}
