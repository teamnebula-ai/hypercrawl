/**
 * fetchStaticSnapshot is inert (Phase 8 C6 review): it snapshots HTML that was already fetched,
 * outside the page's own navigation, so none of the page's code may run again. Inline scripts,
 * inline event handlers and javascript: URLs must not execute, and nothing may reach the
 * network on the page's behalf. Checked with a loopback counter endpoint and a fixture whose
 * scripts, on execution, mutate the DOM and call that endpoint.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { fetchStaticSnapshot } from "./browser.js";

let haveChromium = true;
try {
  await (await chromium.launch({ headless: true })).close();
} catch {
  haveChromium = false;
}

let server: Server;
let base = "";
let hits = 0;
beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url?.startsWith("/beacon")) hits++;
    res.writeHead(204).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const fixture = (beacon: string) => `<!doctype html><html><head><title>Inert</title>
<style>main{display:none}</style>
<script>
  document.addEventListener("DOMContentLoaded", () => {
    const d = document.createElement("h2"); d.textContent = "MUTATED BY INLINE SCRIPT"; document.body.appendChild(d);
  });
  fetch("${beacon}?via=fetch").catch(() => {});
  navigator.sendBeacon && navigator.sendBeacon("${beacon}?via=sendBeacon");
  new Image().src = "${beacon}?via=image";
</script></head>
<body onload="document.body.insertAdjacentHTML('beforeend', '<h2>MUTATED BY ONLOAD</h2>'); fetch('${beacon}?via=onload')">
<main><h1>Listing</h1><p>Plain words that are the page's content.</p>
<img src="/missing.png" alt="" onerror="document.body.insertAdjacentHTML('beforeend', '<h2>MUTATED BY ONERROR</h2>')">
<a href="/next">Next page</a></main></body></html>`;

describe.skipIf(!haveChromium)("fetchStaticSnapshot runs none of the page's code", () => {
  for (const styles of [false, true]) {
    it(`styles:${styles}: no script, handler or request runs`, async () => {
      hits = 0;
      const s = await fetchStaticSnapshot(`${base}/page`, fixture(`${base}/beacon`), { timeoutMs: 15_000, styles });
      await new Promise((r) => setTimeout(r, 300));
      expect(s.aria).not.toMatch(/MUTATED/);
      expect(hits).toBe(0);
      if (!styles) {
        expect(s.aria).toMatch(/heading "Listing"/);
        expect(s.aria).toMatch(/link "Next page"/);
      }
    }, 30_000);
  }
});
