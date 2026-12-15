/**
 * GATED real-browser check of the behaviour layer against the offline fixture
 * (packages/browser/fixtures/human-behaviour). The fixture records trusted pointer/key
 * events and computes bot-tell metrics in page. Unpaced, every click is a teleport to
 * the element centre and keys come out with near-identical zero intervals; paced, the
 * same actions arrive along curved paths, off-centre, with human key cadence, and still
 * succeed. Skipped when Playwright's Chromium is not installed.
 */

import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright";
import { createDriver } from "./driver.js";
import { createPlaywrightDriverPage } from "./driver-playwright.js";
import { createPacer } from "./pacing.js";

const html = (): string =>
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "human-behaviour", "index.html"), "utf8");

function installed(): boolean {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

interface Metrics {
  clicks: number;
  untrustedEvents: number;
  clickAtCentreRate: number;
  pathStraightnessMedian: number;
  teleportClicks: number;
  ikiCV: number;
  identicalIntervalRate: number;
  zeroDwellActions: number;
  actions: number;
}

async function run(paced: boolean): Promise<{ metrics: Metrics; ok: boolean }> {
  const browser = await chromium.launch({ headless: true });
  try {
    const page: Page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    await page.setContent(html());
    const dp = createPlaywrightDriverPage(page);
    const driver = paced
      ? createDriver(dp, { pacer: createPacer({ seed: "fixture-smoke", maxDwellMs: 300, typoRate: 0.05 }) })
      : createDriver(dp);
    const mark = (l: string): Promise<unknown> => page.evaluate(`window.__hc.mark(${JSON.stringify(l)})`);
    for (const id of ["b0", "b4", "b7"]) {
      await mark(id);
      await driver.click({ selector: `#${id}` });
    }
    await mark("t0");
    await driver.type({ selector: "#t0", text: "the quick brown fox" });
    const counts = (await page.evaluate("window.__hc.counts()")) as Record<string, number>;
    const value = (await page.evaluate("window.__hc.value('t0')")) as string;
    const ok = counts.b0 === 1 && counts.b4 === 1 && counts.b7 === 1 && value === "the quick brown fox";
    return { metrics: (await page.evaluate("window.__hc.metrics()")) as Metrics, ok };
  } finally {
    await browser.close();
  }
}

describe.skipIf(!installed())("behaviour fixture (real Chromium)", () => {
  it("paced actions lose the bot tells and still succeed", async () => {
    const before = await run(false);
    const after = await run(true);
    expect(before.ok).toBe(true);
    expect(after.ok).toBe(true);
    // Before: teleport clicks, keys with no real cadence, no dwell.
    expect(before.metrics.teleportClicks).toBe(before.metrics.clicks);
    expect(before.metrics.zeroDwellActions).toBeGreaterThan(0);
    // After.
    expect(after.metrics.untrustedEvents).toBe(0);
    expect(after.metrics.teleportClicks).toBe(0);
    expect(after.metrics.pathStraightnessMedian).toBeLessThan(0.995);
    expect(after.metrics.clickAtCentreRate).toBeLessThan(1);
    expect(after.metrics.ikiCV).toBeGreaterThan(0.2);
    expect(after.metrics.identicalIntervalRate).toBeLessThan(0.1);
    expect(after.metrics.zeroDwellActions).toBe(0);
  }, 90_000);
});
