/**
 * Re-capture the aria-vs-DOM read_page comparison set in real Chromium.
 *
 *   PLAYWRIGHT_BROWSERS_PATH=... npx tsx bench/fixtures/documents/capture-aria.ts
 *
 * Renders each bench/fixtures/documents/aria/*.html page (original fictional pages),
 * takes the agent's read_page text in "dom" and "aria" mode with the real driver, and
 * writes aria/snapshots.json. The `documents` bench suite scores that file offline
 * (the bench never launches a browser).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { chromium } from "playwright";
import { createDriver, createPlaywrightDriverPage, snapshotToText } from "../../adapters.js";
import { BENCH_DIR, listDir } from "../../lib/util.js";

const dir = path.join(BENCH_DIR, "fixtures", "documents", "aria");
const browser = await chromium.launch({ headless: true });
try {
  const pages: Array<{ name: string; dom: string; aria: string; markdown: string }> = [];
  for (const file of listDir(dir).filter((f) => f.endsWith(".html"))) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    await page.setContent(fs.readFileSync(path.join(dir, file), "utf8"), { waitUntil: "load" });
    // tsx compiles with keepNames, so functions passed to page.evaluate reference esbuild's
    // __name helper; define it in the page (the bundled server and vitest do not need this).
    await page.evaluate("globalThis.__name = (f) => f");
    const driver = createDriver(createPlaywrightDriverPage(page));
    const domSnap = await driver.readPage();
    const ariaSnap = await driver.readPage({ snapshot: "aria" });
    if (ariaSnap.mode !== "aria") throw new Error(`${file}: aria snapshot unavailable`);
    pages.push({ name: file, dom: snapshotToText(domSnap), aria: snapshotToText(ariaSnap), markdown: domSnap.markdown });
    await ctx.close();
  }
  const pw = JSON.parse(fs.readFileSync(path.join(BENCH_DIR, "..", "node_modules", "playwright", "package.json"), "utf8")) as { version: string };
  const out = { capturedWith: { playwright: pw.version, chromium: browser.version() }, pages };
  fs.writeFileSync(path.join(dir, "snapshots.json"), JSON.stringify(out, null, 2) + "\n");
  console.log(`wrote ${pages.length} pages to aria/snapshots.json (Chromium ${browser.version()})`);
} finally {
  await browser.close();
}
