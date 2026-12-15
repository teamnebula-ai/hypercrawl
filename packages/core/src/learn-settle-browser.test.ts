/**
 * Real-Chromium checks that the learning loop's recording pass captures data an SPA loads
 * LATE (after hydration, after a timer, through a chained second hop, beside a long poll and
 * repeating analytics beacons), and that it does not hold a static page open.
 *
 * Fixtures are served from 127.0.0.1 under the private-network escape hatch, and run through
 * the real recording openers (Playwright and Puppeteer) and the unchanged `makeLearnApi`.
 * Skipped when no Chromium launches (EGRESS_TEST_CHROMIUM points at a binary when
 * Playwright's own build is absent).
 */
import { createServer, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import "./browser.js";
import { closeBrowserPools } from "./backend/playwright.js";
import { makeLearnApi, openBrowserRecordingSession, type OpenRecordingSession } from "./learn-browser.js";
import { openPuppeteerRecordingSession } from "./learn-puppeteer.js";

let server: Server;
let port = 0;
let canLaunch = false;
const held: ServerResponse[] = [];
const executablePath = process.env.EGRESS_TEST_CHROMIUM || undefined;
const priorPrivate = process.env.HYPERCRAWL_ALLOW_PRIVATE_NETWORK;
const priorPptr = process.env.PUPPETEER_EXECUTABLE_PATH;

const ARTICLE = `<h1>Static article</h1>${"<p>Plain server-rendered prose with nothing loaded later. </p>".repeat(40)}`;
const later = (ms: number, fn: () => void): void => {
  setTimeout(fn, ms);
};
const json = (res: ServerResponse, body: unknown): void => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const html = (res: ServerResponse, body: string): void => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`);
};
/** Client code that renders `items` into #root as real content. */
const RENDER = `function render(d){document.getElementById('root').innerHTML = d.items.map(function(i){return '<article><h2>'+i+'</h2><p>'+'Rendered product details. '.repeat(20)+'</p></article>'}).join('');}`;

beforeAll(async () => {
  process.env.HYPERCRAWL_ALLOW_PRIVATE_NETWORK = "1";
  if (executablePath && !process.env.PUPPETEER_EXECUTABLE_PATH) process.env.PUPPETEER_EXECUTABLE_PATH = executablePath;
  server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    switch (path) {
      case "/static":
        return html(res, `${ARTICLE}<script>window.x = 1</script>`);
      case "/static-images":
        return html(res, `${ARTICLE}<img src="/img.png"><img src="/img.png?2">`);
      case "/img.png":
        return later(200, () => {
          res.writeHead(404);
          res.end();
        });
      // Hydration: the bundle loads, "hydrates" after 1.5 s, then fetches slow data.
      case "/spa-hydrate":
        return html(res, `<div id="root">Loading…</div><script src="/bundle.js"></script>`);
      case "/bundle.js":
        res.writeHead(200, { "content-type": "text/javascript" });
        return res.end(`${RENDER} setTimeout(function(){ fetch('/api/hydrate').then(function(r){return r.json()}).then(render) }, 1500);`);
      case "/api/hydrate":
        return later(2_000, () => json(res, { items: ["HYDRATE-SKU-1"] }));
      // Timer: a silent 3.2 s gap, then a fast fetch.
      case "/spa-timer":
        return html(res, `<div id="root">Loading…</div><script>${RENDER} setTimeout(function(){ fetch('/api/timer').then(function(r){return r.json()}).then(render) }, 3200);</script>`);
      case "/api/timer":
        return json(res, { items: ["TIMER-SKU-2"] });
      // Chained: the second request needs a token from the first, after client work.
      case "/spa-chained":
        return html(
          res,
          `<div id="__next"><div id="root"></div></div><script>${RENDER}
fetch('/api/config').then(function(r){return r.json()}).then(function(c){
  setTimeout(function(){ fetch('/api/items?token=' + c.token).then(function(r){return r.json()}).then(render) }, 1000);
});</script>`,
        );
      case "/api/config":
        return later(1_200, () => json(res, { token: "tok-7" }));
      case "/api/items":
        return later(1_500, () => json(res, { items: ["CHAINED-SKU-3"] }));
      // Long poll that never answers + an analytics beacon every 300 ms + late data.
      case "/spa-longpoll":
        return html(
          res,
          `<div id="app" data-v-app><div id="root"></div></div><script>${RENDER}
fetch('/poll').catch(function(){});
setInterval(function(){ fetch('/collect?t=' + Date.now()).catch(function(){}) }, 300);
setTimeout(function(){ fetch('/api/feed').then(function(r){return r.json()}).then(render) }, 1500);</script>`,
        );
      case "/poll":
        held.push(res);
        return;
      case "/collect":
        res.writeHead(204);
        return res.end();
      case "/api/feed":
        return later(1_000, () => json(res, { items: ["FEED-SKU-4"] }));
      default:
        res.writeHead(404);
        return res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  const probe = await chromium.launch({ executablePath }).catch(() => null);
  canLaunch = probe !== null;
  await probe?.close();
});

afterAll(async () => {
  await closeBrowserPools();
  for (const r of held) r.destroy();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (priorPrivate === undefined) delete process.env.HYPERCRAWL_ALLOW_PRIVATE_NETWORK;
  else process.env.HYPERCRAWL_ALLOW_PRIVATE_NETWORK = priorPrivate;
  if (priorPptr === undefined) delete process.env.PUPPETEER_EXECUTABLE_PATH;
  else process.env.PUPPETEER_EXECUTABLE_PATH = priorPptr;
});

const url = (p: string): string => `http://127.0.0.1:${port}${p}`;

const OPENERS: Array<[string, OpenRecordingSession]> = [
  ["playwright", () => openBrowserRecordingSession({ headless: true })],
  ["puppeteer", () => openPuppeteerRecordingSession({ headless: true })],
];

const SPA_CASES: Array<{ page: string; needle: string; endpoint: string }> = [
  { page: "/spa-hydrate", needle: "HYDRATE-SKU-1", endpoint: "/api/hydrate" },
  { page: "/spa-timer", needle: "TIMER-SKU-2", endpoint: "/api/timer" },
  { page: "/spa-chained", needle: "CHAINED-SKU-3", endpoint: "/api/items?token=tok-7" },
  { page: "/spa-longpoll", needle: "FEED-SKU-4", endpoint: "/api/feed" },
];

describe.each(OPENERS)("learning settle in real Chromium (%s)", (_name, open) => {
  for (const c of SPA_CASES) {
    it(`learns the late data endpoint of ${c.page} within the bounded settle`, async (ctx) => {
      if (!canLaunch) ctx.skip();
      const learn = makeLearnApi(open);
      const t0 = performance.now();
      const req = await learn(url(c.page), c.needle);
      const elapsed = performance.now() - t0;
      expect(req?.url).toBe(url(c.endpoint));
      // Bounded: browser start + load + at most the settle cap, never a 10 s idle timeout.
      expect(elapsed).toBeLessThan(9_000);
    }, 30_000);
  }

  for (const page of ["/static", "/static-images"]) {
    it(`adds at most 1.5 s after load on the non-SPA page ${page}`, async (ctx) => {
      if (!canLaunch) ctx.skip();
      const h = await open();
      try {
        const t0 = performance.now();
        await h.navigate(url(page));
        const r = await h.settle(6_000);
        const elapsed = performance.now() - t0;
        expect(r).toMatchObject({ spa: false, reason: "static" });
        expect(elapsed).toBeLessThan(1_500);
      } finally {
        await h.recorder.stop();
        await h.close();
      }
    }, 30_000);
  }
});
