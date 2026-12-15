/**
 * Real-Chromium checks of the Phase 4 (R6) egress-guard gaps:
 *
 * 1. Puppeteer WebSockets: CDP `Fetch` never pauses a WebSocket handshake, so the
 *    guard has to stop the socket before Chrome dials it.
 * 2. Persistent-profile contexts and contexts without a browser-target session.
 * 3. Page scope (a tab we opened in a person's browser): popups it opens, its
 *    out-of-process iframes and its workers are paused until the guard is on them.
 *
 * The test server records every request and WebSocket upgrade it receives, so a
 * refused destination that Chrome actually dialled shows up in `hits` / `upgrades`.
 * Refused destinations are the loopback NAME `localhost` (refused by name although
 * 127.0.0.1 is trusted here) and `private.test`, which Chrome maps to 127.0.0.1 while
 * the guard's resolver answers 10.0.0.1 (a DNS answer the policy refuses).
 * Skipped when no Chromium is installed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { egressGuardMechanism, installEgressRouteGuard, markExternalBrowser, setEgressResolver } from "./egress.js";

let server: Server;
let port = 0;
let browser: Browser | null = null;
const hits: string[] = [];
const userAgents = new Map<string, string>();
const upgrades: string[] = [];
const executablePath = process.env.EGRESS_TEST_CHROMIUM || undefined;
const RESOLVER_ARGS = ["--host-resolver-rules=MAP *.test 127.0.0.1"];

const secret = (tag: string): string => `http://localhost:${port}/secret?${tag}`;
const dnsSecret = (tag: string): string => `http://private.test:${port}/secret?${tag}`;
const secretHits = (): string[] => hits.filter((h) => h.startsWith("/secret"));

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = req.url ?? "/";
    if (path === "/favicon.ico") {
      res.writeHead(404);
      res.end();
      return;
    }
    hits.push(path);
    userAgents.set(path, String(req.headers["user-agent"] ?? ""));
    const html = (body: string): void => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(body);
    };
    const js = (body: string): void => {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end(body);
    };
    if (path.startsWith("/to-secret")) {
      res.writeHead(302, { location: secret(path.slice("/to-secret?".length)) });
      res.end();
    } else if (path === "/ws-page") {
      html(`<script>
window.openSocket = (url) => new Promise((resolve) => {
  let ws;
  try { ws = new WebSocket(url); } catch (e) { resolve('threw ' + e.name); return; }
  ws.onopen = () => { resolve('open ' + ws.readyState + ' ' + ws.url); ws.close(); };
  ws.onerror = () => resolve('error ' + ws.readyState);
});
</script>`);
    } else if (path === "/opener") {
      html(`<script>window.open('/popup')</script>`);
    } else if (path === "/popup") {
      html(`<img src="${secret("popup")}"><img src="/to-secret?popup-redirect"><img src="/popup-ok">`);
    } else if (path === "/dns-opener") {
      html(`<script>window.open('/dns-popup')</script>`);
    } else if (path === "/dns-popup") {
      html(`<img src="${dnsSecret("dns-popup")}"><img src="/dns-popup-ok">`);
    } else if (path === "/noopener-opener") {
      html(`<a id="l" href="/noopener-popup" target="_blank" rel="noopener">x</a>`);
    } else if (path === "/noopener-popup") {
      html(`<img src="${secret("noopener")}"><img src="/noopener-ok">`);
    } else if (path === "/oopif-page") {
      html(`<iframe src="http://other.test:${port}/oopif-frame"></iframe>`);
    } else if (path === "/oopif-frame") {
      html(`<img src="${secret("oopif")}"><img src="/oopif-ok">`);
    } else if (path === "/worker-page") {
      html(`<script>new Worker('/worker.js')</script>`);
    } else if (path === "/worker.js") {
      js(`fetch('${secret("worker")}').catch(() => {}).then(() => fetch('/worker-ok'))`);
    } else if (path === "/subresources") {
      html(`<img src="/to-secret?img"><img src="/sub-ok">`);
    } else {
      html(`<title>${path}</title>${path}`);
    }
  });
  server.on("upgrade", (req, socket) => {
    const path = req.url ?? "/";
    upgrades.push(`${req.headers.host} ${path}`);
    if (path.startsWith("/ok-ws")) {
      const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.on("error", () => {});
      setTimeout(() => socket.destroy(), 2_000).unref();
      return;
    }
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  browser = await chromium.launch({ executablePath, args: RESOLVER_ARGS }).catch(() => null);
});

afterAll(async () => {
  setEgressResolver(null);
  await browser?.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const resolver = async (hostname: string) =>
  hostname === "private.test" ? [{ address: "10.0.0.1", family: 4 as const }] : [{ address: "127.0.0.1", family: 4 as const }];

const policy = (blocked: string[]) => ({
  allowPrivate: false,
  trustedAddresses: ["127.0.0.1"],
  resolver,
  onBlocked: (url: string) => blocked.push(url),
});

async function waitFor(predicate: () => boolean, ms = 3_000): Promise<void> {
  const until = Date.now() + ms;
  while (!predicate() && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
}

/** A Chromium we start ourselves with a DevTools port: stands in for a person's browser. */
async function startDebuggableChromium(extraArgs: string[] = []): Promise<{ wsUrl: string; httpUrl: string; stop: () => Promise<void> } | null> {
  const bin = executablePath ?? chromium.executablePath();
  const profile = mkdtempSync(join(tmpdir(), "egress-gaps-"));
  let child: ChildProcess;
  try {
    // The fixture opens a child on page load without a user gesture. Match
    // Playwright's test launcher so Chrome actually creates the child to guard.
    child = spawn(bin, ["--headless", "--disable-popup-blocking", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", ...RESOLVER_ARGS, ...extraArgs, "about:blank"], {
      stdio: ["ignore", "ignore", "pipe"],
    });
  } catch {
    return null;
  }
  const wsUrl = await new Promise<string | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), 10_000);
    child.on("error", () => resolve(null));
    child.stderr?.on("data", (d: Buffer) => {
      const m = String(d).match(/ws:\/\/\S+/);
      if (m) {
        clearTimeout(timer);
        resolve(m[0]);
      }
    });
  });
  const stop = async (): Promise<void> => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => { child.kill("SIGKILL"); }, 3_000);
        child.once("exit", () => { clearTimeout(timeout); resolve(); });
        child.kill();
      });
    }
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  };
  if (!wsUrl) {
    await stop();
    return null;
  }
  return { wsUrl, httpUrl: `http://${new URL(wsUrl).host}`, stop };
}

// ---------------------------------------------------------------------------
// Gap 1: Puppeteer WebSockets

describe("gap 1: Puppeteer WebSocket handshakes", () => {
  it("refuses a socket to a refused host (by name and by DNS answer) before Chrome dials it, and allows a public one", async (ctx) => {
    if (!browser) ctx.skip();
    const puppeteer = (await import("puppeteer")).default;
    const pBrowser = await puppeteer
      .launch({ headless: true, executablePath: executablePath ?? chromium.executablePath(), args: RESOLVER_ARGS })
      .catch(() => null);
    if (!pBrowser) ctx.skip();
    try {
      const page = await pBrowser!.newPage();
      const blocked: string[] = [];
      await installEgressRouteGuard(page, policy(blocked));
      expect(egressGuardMechanism(page)).toBe("cdp-browser");
      await page.goto(`http://127.0.0.1:${port}/ws-page`);
      upgrades.length = 0;
      const byName = await page.evaluate((u) => (globalThis as unknown as { openSocket(u: string): Promise<string> }).openSocket(u), `ws://localhost:${port}/ws-name`);
      const byDns = await page.evaluate((u) => (globalThis as unknown as { openSocket(u: string): Promise<string> }).openSocket(u), `ws://private.test:${port}/ws-dns`);
      expect(byName).toBe("error 3");
      expect(byDns).toBe("error 3");
      expect(upgrades).toEqual([]);
      expect(blocked).toEqual([`ws://localhost:${port}/ws-name`, `ws://private.test:${port}/ws-dns`]);

      const allowed = await page.evaluate((u) => (globalThis as unknown as { openSocket(u: string): Promise<string> }).openSocket(u), `ws://127.0.0.1:${port}/ok-ws`);
      expect(allowed).toBe(`open 1 ws://127.0.0.1:${port}/ok-ws`);
      expect(upgrades).toEqual([`127.0.0.1:${port} /ok-ws`]);
      // Constructor errors stay native: a bad scheme still throws synchronously.
      const bad = await page.evaluate((u) => (globalThis as unknown as { openSocket(u: string): Promise<string> }).openSocket(u), "ftp://x.example/");
      expect(bad).toBe("threw SyntaxError");
    } finally {
      await pBrowser!.close();
    }
  }, 60_000);

  it("also guards WebSockets of a page in a connected (page-scope) Puppeteer browser", async (ctx) => {
    if (!browser) ctx.skip();
    const puppeteer = (await import("puppeteer")).default;
    const owner = await puppeteer
      .launch({ headless: true, executablePath: executablePath ?? chromium.executablePath(), args: RESOLVER_ARGS })
      .catch(() => null);
    if (!owner) ctx.skip();
    const connected = await puppeteer.connect({ browserWSEndpoint: owner!.wsEndpoint() });
    try {
      const page = await connected.newPage();
      const blocked: string[] = [];
      await installEgressRouteGuard(page, policy(blocked));
      expect(egressGuardMechanism(page)).toBe("cdp-page");
      await page.goto(`http://127.0.0.1:${port}/ws-page`);
      upgrades.length = 0;
      const result = await page.evaluate((u) => (globalThis as unknown as { openSocket(u: string): Promise<string> }).openSocket(u), `ws://localhost:${port}/ws-page-scope`);
      expect(result).toBe("error 3");
      expect(upgrades).toEqual([]);
      expect(blocked).toEqual([`ws://localhost:${port}/ws-page-scope`]);
    } finally {
      await connected.disconnect();
      await owner!.close();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Gap 2: persistent profiles and contexts without a browser-target session

describe("gap 2: persistent-profile contexts", () => {
  it("guards a persistent profile at the browser target and sends popups' first request with the identity's UA", async (ctx) => {
    if (!browser) ctx.skip();
    const { withDrivablePage } = await import("./browser.js");
    // The production policy (no trusted loopback): site.test is "public", private.test
    // resolves to a refused address; Chrome maps both to the test server.
    setEgressResolver(async (h) => (h === "private.test" ? [{ address: "10.0.0.1", family: 4 }] : [{ address: "93.184.216.34", family: 4 }]));
    const profile = mkdtempSync(join(tmpdir(), "egress-gaps-profile-"));
    const { page, close } = await withDrivablePage({ userDataDir: profile, executablePath, launch: { args: RESOLVER_ARGS } });
    try {
      const pwPage = page as unknown as import("playwright").Page;
      expect(egressGuardMechanism(pwPage.context())).toBe("cdp-browser");
      hits.length = 0;
      userAgents.clear();
      const popup = pwPage.context().waitForEvent("page");
      await pwPage.goto(`http://site.test:${port}/opener`);
      await (await popup).waitForLoadState();
      await waitFor(() => hits.includes("/popup-ok"));
      // Chrome followed nothing from Node: each document was requested once.
      expect(hits.filter((h) => h === "/opener")).toEqual(["/opener"]);
      expect(secretHits()).toEqual([]);
      // The popup's first request (sent before any per-page override reaches it) carries
      // the same User-Agent as the tab that opened it.
      expect(userAgents.get("/popup")).toBe(userAgents.get("/opener"));
      expect(userAgents.get("/popup-ok")).toBe(userAgents.get("/opener"));
    } finally {
      await close();
      setEgressResolver(null);
      rmSync(profile, { recursive: true, force: true });
    }
  }, 60_000);

  it("guards a whole context that has no browser-target session over CDP: a refused subresource redirect hop is never sent", async (ctx) => {
    if (!browser) ctx.skip();
    const chrome = await startDebuggableChromium();
    if (!chrome) ctx.skip();
    const external = await chromium.connectOverCDP(chrome!.wsUrl);
    markExternalBrowser(external, chrome!.httpUrl);
    try {
      const context = await external.newContext();
      await context.newPage();
      const blocked: string[] = [];
      await installEgressRouteGuard(context, policy(blocked));
      const page = await context.newPage();
      hits.length = 0;
      // (The route fallback closes the page when it sees a refused redirect hop.)
      await page.goto(`http://127.0.0.1:${port}/subresources`).catch(() => {});
      await waitFor(() => hits.includes("/sub-ok") && blocked.length >= 1);
      expect(hits).toContain("/to-secret?img");
      expect(secretHits()).toEqual([]);
      expect(blocked).toEqual([secret("img")]);
      expect(egressGuardMechanism(context)).toBe("cdp-page");
    } finally {
      await external.close();
      await chrome!.stop();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Gap 3: page scope in a person's browser

describe("gap 3: page scope covers child targets from their first request", () => {
  it("Playwright attach: popups (with and without opener), OOPIFs and workers of the guarded tab, and nothing else", async (ctx) => {
    if (!browser) ctx.skip();
    const chrome = await startDebuggableChromium(["--site-per-process"]);
    if (!chrome) ctx.skip();
    const external = await chromium.connectOverCDP(chrome!.wsUrl);
    markExternalBrowser(external, chrome!.wsUrl);
    try {
      const context = external.contexts()[0]!;
      const personTab = context.pages()[0] ?? (await context.newPage());
      const page = await context.newPage();
      const blocked: string[] = [];
      await installEgressRouteGuard(page, { ...policy(blocked), scope: "page" });
      expect(egressGuardMechanism(page)).toBe("cdp-page");

      hits.length = 0;
      const popup = context.waitForEvent("page");
      await page.goto(`http://127.0.0.1:${port}/opener`);
      await (await popup).waitForLoadState();
      await waitFor(() => hits.includes("/popup-ok") && blocked.length >= 2);
      expect(secretHits()).toEqual([]);
      expect(blocked).toEqual(expect.arrayContaining([secret("popup"), secret("popup-redirect")]));

      const noopener = context.waitForEvent("page");
      await page.goto(`http://127.0.0.1:${port}/noopener-opener`);
      await page.click("#l");
      await (await noopener).waitForLoadState();
      await waitFor(() => hits.includes("/noopener-ok") && blocked.includes(secret("noopener")));

      await page.goto(`http://127.0.0.1:${port}/oopif-page`);
      await waitFor(() => hits.includes("/oopif-ok") && blocked.includes(secret("oopif")));

      await page.goto(`http://127.0.0.1:${port}/worker-page`);
      await waitFor(() => hits.includes("/worker-ok") && blocked.includes(secret("worker")));

      expect(blocked).toEqual(expect.arrayContaining([secret("noopener"), secret("oopif"), secret("worker")]));
      expect(secretHits()).toEqual([]);

      // The person's own tab is not intercepted.
      hits.length = 0;
      await personTab.goto(`http://127.0.0.1:${port}/subresources`);
      await waitFor(() => hits.includes("/secret?img"));
      expect(secretHits()).toEqual(["/secret?img"]);
    } finally {
      await external.close();
      await chrome!.stop();
    }
  }, 90_000);

  it("Puppeteer connected browser: popups opened by the guarded page are guarded from their first request", async (ctx) => {
    if (!browser) ctx.skip();
    const puppeteer = (await import("puppeteer")).default;
    const owner = await puppeteer
      .launch({ headless: true, executablePath: executablePath ?? chromium.executablePath(), args: RESOLVER_ARGS })
      .catch(() => null);
    if (!owner) ctx.skip();
    const connected = await puppeteer.connect({ browserWSEndpoint: owner!.wsEndpoint() });
    try {
      const page = await connected.newPage();
      const blocked: string[] = [];
      await installEgressRouteGuard(page, policy(blocked));
      expect(egressGuardMechanism(page)).toBe("cdp-page");
      hits.length = 0;
      await page.goto(`http://127.0.0.1:${port}/opener`);
      await waitFor(() => hits.includes("/popup-ok") && blocked.length >= 2, 5_000);
      expect(secretHits()).toEqual([]);
      expect(blocked).toEqual(expect.arrayContaining([secret("popup"), secret("popup-redirect")]));
    } finally {
      await connected.disconnect();
      await owner!.close();
    }
  }, 60_000);

  it("withDrivablePage on an attached browser guards popups of the tab it opened", async (ctx) => {
    if (!browser) ctx.skip();
    const chrome = await startDebuggableChromium();
    if (!chrome) ctx.skip();
    const { withDrivablePage } = await import("./browser.js");
    setEgressResolver(async (h) => (h === "private.test" ? [{ address: "10.0.0.1", family: 4 }] : [{ address: "93.184.216.34", family: 4 }]));
    const { page, close } = await withDrivablePage({ cdpUrl: chrome!.httpUrl });
    try {
      const pwPage = page as unknown as import("playwright").Page;
      hits.length = 0;
      const popup = pwPage.context().waitForEvent("page");
      await pwPage.goto(`http://site.test:${port}/dns-opener`);
      await (await popup).waitForLoadState();
      await waitFor(() => hits.includes("/dns-popup-ok"));
      expect(hits).toContain("/dns-popup");
      expect(secretHits()).toEqual([]);
    } finally {
      await close();
      setEgressResolver(null);
      await chrome!.stop();
    }
  }, 60_000);
});
