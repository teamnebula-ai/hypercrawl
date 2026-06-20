/**
 * @hypercrawl/agent — GATED model-in-the-loop Computer-Use smoke (REAL Anthropic call).
 *
 * The full vision loop end-to-end: a REAL Anthropic Computer-Use call drives a REAL headful
 * Puppeteer fixture page. This is the most expensive test in the suite (it spends real
 * tokens and launches a browser), so it is DOUBLE-GATED and SKIPPED BY DEFAULT:
 *   - skipped unless `ANTHROPIC_API_KEY` is set (no key -> no paid call), AND
 *   - skipped unless Puppeteer's Chromium is installed (no binary -> no browser).
 * On CI and on a normal `vitest run` with no key, it does not execute. A developer with a
 * key + browser can opt in to verify the real computer-use beta path wires up.
 *
 * It bounds spend HARD (maxSteps + a small maxUsd) so even a misbehaving model can't run up
 * a bill. It asserts only that the loop COMPLETES and returns a well-formed result (a
 * terminal stoppedReason, a finalUrl) — it does NOT assert the model accomplished a
 * specific UI goal, because model behavior is non-deterministic and asserting on it would
 * make the test flaky. The dispatcher's real page-state changes are covered deterministically
 * by `vision-driver.smoke.test.ts` (no model); this test only proves the model<->loop wiring.
 */

import { describe, it, expect } from "vitest";
import { existsSync } from "node:fs";
import { getBackend } from "@hypercrawl/core";
import { runVisionLoop } from "./vision-loop.js";

function puppeteerInstalled(): boolean {
  try {
    const p = getBackend("puppeteer").executablePath();
    return !!p && existsSync(p);
  } catch {
    return false;
  }
}

const HAVE_KEY = !!process.env.ANTHROPIC_API_KEY;
const INSTALLED = puppeteerInstalled();
const RUN = HAVE_KEY && INSTALLED;

describe.skipIf(!RUN)("vision loop real model smoke (gated on ANTHROPIC_API_KEY + Puppeteer)", () => {
  it(
    "runs the Computer-Use loop against a real page and returns a well-formed result",
    async () => {
      // A trivial, self-contained data: URL page so there's no network dependency. The goal
      // is bounded and benign; the guards cap spend regardless of what the model does.
      const dataUrl =
        "data:text/html," +
        encodeURIComponent(
          "<!doctype html><title>Smoke</title><body style='font:48px sans-serif'>HELLO VISION</body>",
        );

      const result = await runVisionLoop({
        goal: "Read the page and report the large heading text, then stop.",
        url: dataUrl,
        backend: "puppeteer",
        headless: true,
        // HARD spend bounds — even a misbehaving model can't run up a bill.
        maxSteps: 4,
        maxUsd: 0.5,
        apiKey: process.env.ANTHROPIC_API_KEY,
      });

      // Wiring assertions only (model behavior is non-deterministic): the loop completed
      // with a terminal reason, took at least one step, and reported a final URL.
      expect(["end_turn", "max_steps", "max_usd"]).toContain(result.stoppedReason);
      expect(result.steps).toBeGreaterThanOrEqual(1);
      expect(typeof result.finalUrl).toBe("string");
      expect(result.usdSpent).toBeGreaterThanOrEqual(0);
    },
    120000,
  );
});
