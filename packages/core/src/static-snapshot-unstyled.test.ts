/**
 * fetchStaticSnapshot styles:false (Phase 8 C6): some pages ship their content in the HTML but
 * hide it with CSS until their scripts run (a "loading…" shell over a full listing). The
 * unstyled snapshot drops <style>, stylesheet links and stylesheet requests so that content
 * shows up in the aria tree.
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

const HTML = `<!doctype html><html><head><title>Listings</title>
<style>main{display:none}</style><link rel="stylesheet" href="https://static.test/site.css"></head>
<body><div class="spinner">loading</div><main><h1>Bikes for sale</h1>
<ol><li><a href="/b/1">Steel touring frame, 56cm</a> $400</li><li><a href="/b/2">Folding commuter</a> $250</li></ol></main></body></html>`;

describe.skipIf(!haveChromium)("fetchStaticSnapshot styles:false", () => {
  it("shows content the page's CSS hides", async () => {
    const styled = await fetchStaticSnapshot("https://static.test/list", HTML, { timeoutMs: 15_000 });
    expect(styled.aria).not.toContain("Steel touring frame");
    const s = await fetchStaticSnapshot("https://static.test/list", HTML, { timeoutMs: 15_000, styles: false });
    expect(s.title).toBe("Listings");
    expect(s.aria).toMatch(/heading "Bikes for sale"/);
    expect(s.aria).toMatch(/link "Steel touring frame, 56cm"/);
  }, 30_000);
});
