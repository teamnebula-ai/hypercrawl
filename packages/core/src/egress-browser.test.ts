/**
 * Real-Chromium checks of the egress guard. The default mechanism is Chrome-native CDP
 * `Fetch`: every request, including each redirect hop, pauses before it is sent and a
 * refused hop is never requested. Covered for Playwright (browser-target and per-page
 * sessions), Puppeteer, and the Phase 2 `route` fallback. Skipped when no Chromium is
 * installed (EGRESS_TEST_CHROMIUM points at a binary when Playwright's own is absent).
 *
 * The refused destination is `localhost:<port>`: the policy refuses the loopback NAME
 * even though 127.0.0.1 is trusted for the test, so if the browser ever sent that
 * request the server would record it.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { egressGuardMechanism, installEgressRouteGuard } from "./egress.js";

let server: Server;
let port = 0;
let browser: Browser | null = null;
const hits: string[] = [];
const methods: string[] = [];
const upgrades: string[] = [];
const executablePath = process.env.EGRESS_TEST_CHROMIUM || undefined;

const secret = (): string => `http://localhost:${port}/secret`;

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = req.url ?? "/";
    if (path === "/favicon.ico") {
      res.writeHead(404);
      res.end();
      return;
    }
    hits.push(path);
    const html = (body: string): void => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(body);
    };
    if (path === "/a") {
      res.writeHead(302, { location: "/b" });
      res.end();
    } else if (path === "/b") {
      res.writeHead(302, { location: secret() });
      res.end();
    } else if (path.startsWith("/to-secret")) {
      res.writeHead(302, { location: secret() });
      res.end();
    } else if (path === "/form") {
      html('<form method="post" action="/post"><input name="a" value="1"></form><script>document.forms[0].submit()</script>');
    } else if (path === "/post") {
      methods.push(`${req.method} /post`);
      res.writeHead(303, { location: "/ok" });
      res.end();
    } else if (path === "/hop") {
      res.writeHead(301, { location: "/ok" });
      res.end();
    } else if (path === "/subresources") {
      html(`<title>subs</title><img src="/to-secret?img">
<script>
fetch('/to-secret?fetch').catch(() => {});
const x = new XMLHttpRequest(); x.open('GET', '/to-secret?xhr'); x.send();
</script>`);
    } else if (path === "/worker-page") {
      html(`<script>new Worker('/worker.js')</script>`);
    } else if (path === "/worker.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end(`fetch('${secret()}?worker').catch(() => {}); fetch('/worker-ok')`);
    } else if (path === "/opener") {
      html(`<script>window.open('/popup')</script>`);
    } else if (path === "/popup") {
      html(`<img src="${secret()}?popup"><img src="/popup-ok">`);
    } else if (path === "/oopif-page") {
      html(`<iframe src="http://other.test:${port}/oopif-frame"></iframe><script>navigator.serviceWorker.register('/sw.js')</script>`);
    } else if (path === "/oopif-frame") {
      html(`<img src="${secret()}?oopif"><img src="/oopif-ok">`);
    } else if (path === "/sw.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end(`self.addEventListener('install', (e) => e.waitUntil(fetch('${secret()}?sw').catch(() => {}).then(() => fetch('/sw-ok'))))`);
    } else if (path === "/ws-page") {
      html(`<script>
window.wsResult = new Promise((resolve) => {
  const ws = new WebSocket('ws://localhost:${port}/ws');
  ws.onerror = () => resolve('error');
  ws.onclose = () => resolve('closed');
  ws.onopen = () => resolve('open');
});
</script>`);
    } else {
      html(`<title>${path}</title>${path}`);
    }
  });
  server.on("upgrade", (req, socket) => {
    upgrades.push(req.url ?? "/");
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  browser = await chromium.launch({ executablePath }).catch(() => null);
});

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const policy = (blocked: string[]) => ({
  allowPrivate: false,
  trustedAddresses: ["127.0.0.1"],
  onBlocked: (url: string) => blocked.push(url),
});

async function waitFor(predicate: () => boolean, ms = 3_000): Promise<void> {
  const until = Date.now() + ms;
  while (!predicate() && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
}

describe("CDP egress guard in Chromium (Playwright, browser target)", () => {
  it("checks every navigation redirect hop before Chrome sends it, and sends each hop once", async (ctx) => {
    if (!browser) ctx.skip();
    const context = await browser!.newContext();
    const blocked: string[] = [];
    await installEgressRouteGuard(context, policy(blocked));
    expect(egressGuardMechanism(context)).toBe("cdp-browser");
    const page = await context.newPage();
    try {
      hits.length = 0;
      await page.goto(`http://127.0.0.1:${port}/hop`);
      expect(await page.title()).toBe("/ok");
      // Chrome follows the chain itself: no Node-side walk, so no duplicate request.
      expect(hits).toEqual(["/hop", "/ok"]);

      hits.length = 0;
      methods.length = 0;
      await page.goto(`http://127.0.0.1:${port}/form`);
      await page.waitForURL(`http://127.0.0.1:${port}/ok`);
      // POST answered with 303: the POST is sent once and the browser follows with GET.
      expect(methods).toEqual(["POST /post"]);
      expect(hits.filter((h) => h === "/ok")).toEqual(["/ok"]);

      hits.length = 0;
      await expect(page.goto(`http://127.0.0.1:${port}/a`)).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
      // /a -> /b -> localhost/secret: the third hop paused, was refused, never sent.
      expect(hits).toEqual(["/a", "/b"]);
      expect(blocked).toEqual([secret()]);
    } finally {
      await context.close();
    }
  }, 30_000);

  it("never sends a subresource redirect hop (img, fetch, XHR) to a refused address", async (ctx) => {
    if (!browser) ctx.skip();
    const context = await browser!.newContext();
    const blocked: string[] = [];
    await installEgressRouteGuard(context, policy(blocked));
    const page = await context.newPage();
    try {
      hits.length = 0;
      await page.goto(`http://127.0.0.1:${port}/subresources`);
      await waitFor(() => blocked.length >= 3);
      expect(hits.filter((h) => h.startsWith("/to-secret")).sort()).toEqual(["/to-secret?fetch", "/to-secret?img", "/to-secret?xhr"]);
      expect(hits.filter((h) => h.startsWith("/secret"))).toEqual([]);
      expect(blocked.length).toBe(3);
      // The page itself stays open: only the refused requests failed.
      expect(page.isClosed()).toBe(false);
    } finally {
      await context.close();
    }
  }, 30_000);

  it("covers dedicated workers and popups from their first request", async (ctx) => {
    if (!browser) ctx.skip();
    const context = await browser!.newContext();
    const blocked: string[] = [];
    await installEgressRouteGuard(context, policy(blocked));
    const page = await context.newPage();
    try {
      hits.length = 0;
      await page.goto(`http://127.0.0.1:${port}/worker-page`);
      await waitFor(() => hits.includes("/worker-ok") && blocked.length >= 1);
      expect(blocked).toContain(`${secret()}?worker`);

      blocked.length = 0;
      const popup = context.waitForEvent("page");
      await page.goto(`http://127.0.0.1:${port}/opener`);
      await (await popup).waitForLoadState();
      await waitFor(() => hits.includes("/popup-ok") && blocked.length >= 1);
      expect(blocked).toContain(`${secret()}?popup`);
      expect(hits.filter((h) => h.startsWith("/secret"))).toEqual([]);
    } finally {
      await context.close();
    }
  }, 30_000);

  it("covers out-of-process iframes and service workers", async (ctx) => {
    if (!browser) ctx.skip();
    // A separate browser with strict site isolation, so the iframe is its own target.
    const isolated = await chromium
      .launch({ executablePath, args: ["--site-per-process", "--host-resolver-rules=MAP other.test 127.0.0.1"] })
      .catch(() => null);
    if (!isolated) ctx.skip();
    try {
      const context = await isolated!.newContext();
      const blocked: string[] = [];
      await installEgressRouteGuard(context, policy(blocked));
      const page = await context.newPage();
      hits.length = 0;
      await page.goto(`http://127.0.0.1:${port}/oopif-page`);
      await waitFor(() => hits.includes("/oopif-ok") && hits.includes("/sw-ok") && blocked.length >= 2, 5_000);
      expect(blocked).toEqual(expect.arrayContaining([`${secret()}?oopif`, `${secret()}?sw`]));
      expect(hits.filter((h) => h.startsWith("/secret"))).toEqual([]);
    } finally {
      await isolated!.close();
    }
  }, 30_000);

  it("still checks WebSocket handshakes (routeWebSocket)", async (ctx) => {
    if (!browser) ctx.skip();
    const context = await browser!.newContext();
    const blocked: string[] = [];
    await installEgressRouteGuard(context, policy(blocked));
    const page = await context.newPage();
    try {
      upgrades.length = 0;
      await page.goto(`http://127.0.0.1:${port}/ws-page`);
      const result = await page.evaluate(() => (globalThis as unknown as { wsResult: Promise<string> }).wsResult);
      expect(result).not.toBe("open");
      expect(upgrades).toEqual([]);
      expect(blocked).toEqual([`ws://localhost:${port}/ws`]);
    } finally {
      await context.close();
    }
  }, 30_000);

  it("coexists with a Playwright route handler on the same page", async (ctx) => {
    if (!browser) ctx.skip();
    const context = await browser!.newContext();
    const blocked: string[] = [];
    await installEgressRouteGuard(context, policy(blocked));
    const page = await context.newPage();
    const routed: string[] = [];
    await page.route("**/*", (route) => {
      routed.push(route.request().url());
      return route.continue();
    });
    try {
      hits.length = 0;
      await expect(page.goto(`http://127.0.0.1:${port}/a`)).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
      expect(hits).toEqual(["/a", "/b"]);
      // Let Chrome commit its error page before the next navigation.
      await page.waitForURL(/^chrome-error:/).catch(() => {});
      await page.goto(`http://127.0.0.1:${port}/hop`);
      expect(await page.title()).toBe("/ok");
      expect(routed).toContain(`http://127.0.0.1:${port}/hop`);
    } finally {
      await context.close();
    }
  }, 30_000);
});

describe("CDP egress guard in Chromium (Playwright, page scope as for CDP attach)", () => {
  it("guards only the given page and never sends a refused hop", async (ctx) => {
    if (!browser) ctx.skip();
    const context = await browser!.newContext();
    const guardedPage = await context.newPage();
    const other = await context.newPage();
    const blocked: string[] = [];
    await installEgressRouteGuard(guardedPage, { ...policy(blocked), scope: "page" });
    expect(egressGuardMechanism(guardedPage)).toBe("cdp-page");
    try {
      hits.length = 0;
      await expect(guardedPage.goto(`http://127.0.0.1:${port}/a`)).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
      expect(hits).toEqual(["/a", "/b"]);
      // Another tab of the same (person's) context is not intercepted at all.
      hits.length = 0;
      await other.goto(`http://127.0.0.1:${port}/a`);
      expect(hits).toEqual(["/a", "/b", "/secret"]);
    } finally {
      await context.close();
    }
  }, 30_000);
});

describe("route fallback mechanism in Chromium (Phase 2 behaviour)", () => {
  it("walks navigation redirects from Node and aborts before the refused hop", async (ctx) => {
    if (!browser) ctx.skip();
    const context = await browser!.newContext();
    const blocked: string[] = [];
    await installEgressRouteGuard(context, { ...policy(blocked), mechanism: "route" });
    expect(egressGuardMechanism(context)).toBe("route");
    const page = await context.newPage();
    try {
      hits.length = 0;
      await page.goto(`http://127.0.0.1:${port}/hop`);
      expect(hits).toEqual(["/hop", "/ok", "/ok"]);
      hits.length = 0;
      await expect(page.goto(`http://127.0.0.1:${port}/a`)).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT|ERR_ABORTED/);
      expect(hits).toEqual(["/a", "/b"]);
      expect(blocked).toEqual([secret()]);
    } finally {
      await context.close();
    }
  }, 30_000);
});

describe("CDP egress guard in Chromium (Puppeteer)", () => {
  it("checks navigation and subresource redirect hops before they are sent", async (ctx) => {
    if (!browser) ctx.skip();
    const puppeteer = (await import("puppeteer")).default;
    const pBrowser = await puppeteer
      .launch({ headless: true, executablePath: executablePath ?? chromium.executablePath() })
      .catch(() => null);
    if (!pBrowser) ctx.skip();
    try {
      const page = await pBrowser!.newPage();
      const blocked: string[] = [];
      await installEgressRouteGuard(page, policy(blocked));
      expect(egressGuardMechanism(page)).toBe("cdp-browser");
      hits.length = 0;
      await expect(page.goto(`http://127.0.0.1:${port}/a`)).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
      expect(hits).toEqual(["/a", "/b"]);
      hits.length = 0;
      blocked.length = 0;
      await page.goto(`http://127.0.0.1:${port}/subresources`);
      await waitFor(() => blocked.length >= 3);
      expect(hits.filter((h) => h.startsWith("/secret"))).toEqual([]);
      expect(blocked.length).toBe(3);
      // The page's own request interception stays free for other code.
      await page.setRequestInterception(true);
      page.on("request", (r) => void r.continue());
      hits.length = 0;
      await expect(page.goto(`http://127.0.0.1:${port}/a`)).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
      expect(hits).toEqual(["/a", "/b"]);
    } finally {
      await pBrowser!.close();
    }
  }, 60_000);
});

describe("CDP egress guard with an authenticating proxy", () => {
  it("leaves proxy authentication to the backend (Playwright proxy creds, Puppeteer page.authenticate)", async (ctx) => {
    if (!browser) ctx.skip();
    const proxied: string[] = [];
    const proxy = createServer((req, res) => {
      if (req.headers["proxy-authorization"] !== `Basic ${Buffer.from("u:p").toString("base64")}`) {
        res.writeHead(407, { "proxy-authenticate": 'Basic realm="x"' });
        res.end();
        return;
      }
      proxied.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<title>proxied</title>");
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const proxyPort = (proxy.address() as AddressInfo).port;
    try {
      const context = await browser!.newContext({ proxy: { server: `http://127.0.0.1:${proxyPort}`, username: "u", password: "p" } });
      await installEgressRouteGuard(context, { allowPrivate: false, resolver: async () => [{ address: "93.184.216.34", family: 4 }] });
      const page = await context.newPage();
      await page.goto("http://public.example/pw");
      expect(await page.title()).toBe("proxied");
      await context.close();

      const puppeteer = (await import("puppeteer")).default;
      const pBrowser = await puppeteer
        .launch({ headless: true, executablePath: executablePath ?? chromium.executablePath(), args: [`--proxy-server=127.0.0.1:${proxyPort}`] })
        .catch(() => null);
      if (pBrowser) {
        try {
          const pPage = await pBrowser.newPage();
          await pPage.authenticate({ username: "u", password: "p" });
          await installEgressRouteGuard(pPage, { allowPrivate: false, resolver: async () => [{ address: "93.184.216.34", family: 4 }] });
          await pPage.goto("http://public.example/pptr");
          expect(await pPage.title()).toBe("proxied");
        } finally {
          await pBrowser.close();
        }
      }
      expect(proxied).toContain("http://public.example/pw");
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  }, 60_000);
});
