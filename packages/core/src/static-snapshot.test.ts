/**
 * fetchStaticSnapshot (HYPERCRAWL_SNAPSHOT reads, Phase 8 C6): the aria snapshot of HTML that
 * was fetched without a browser (the fetch-first path, or a rung that returns HTML only).
 * The HTML is served to a page at its own URL; nothing else is fetched except stylesheets,
 * so content the page's CSS hides stays out of the snapshot and its external scripts never run.
 */
import { describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { fetchStaticSnapshot } from "./browser.js";

let haveChromium = true;
try {
  await (await chromium.launch({ headless: true })).close();
} catch {
  haveChromium = false;
}

const HTML = `<!doctype html><html><head><title>Static page</title>
<style>.gone{display:none}</style>
<script src="https://static.test/app.js"></script></head>
<body><main><h1>Static heading</h1><p>Visible words on the page.</p><div class="gone">Hidden menu text</div>
<a href="/next">Next page</a></main></body></html>`;

describe.skipIf(!haveChromium)("fetchStaticSnapshot", () => {
  it("snapshots fetched HTML at its URL, honouring inline CSS, without fetching scripts", async () => {
    const s = await fetchStaticSnapshot("https://static.test/page", HTML, { timeoutMs: 15_000 });
    expect(s.title).toBe("Static page");
    expect(s.aria).toMatch(/heading "Static heading"/);
    expect(s.aria).toContain("Visible words on the page.");
    expect(s.aria).toMatch(/link "Next page"/);
    expect(s.aria).not.toContain("Hidden menu text");
  }, 30_000);
});
