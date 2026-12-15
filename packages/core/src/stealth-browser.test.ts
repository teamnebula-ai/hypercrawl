/**
 * Real-Chromium check that the stealth identity is coherent end to end, per backend:
 * the User-Agent header, every Sec-CH-UA* header (main document, subresources, a
 * popup's first request, a worker), navigator.userAgent / platform / userAgentData
 * (low and high entropy) and the WebGL vendor/renderer all agree with each other AND
 * with the version of the browser that is actually running.
 *
 * The echo server is on 127.0.0.1 (a secure context, so Chrome sends client hints).
 * The first case composes the owned-context setup exactly as browser.ts does, with the
 * egress guard trusting 127.0.0.1, so the CDP guard's Sec-CH-UA normalization is
 * exercised on popups and workers too. The backend cases run the real backends under
 * the private-network escape hatch (no guard): Chrome's own UA override + metadata and
 * the init scripts alone must already be coherent. Skipped when no Chromium launches.
 */
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Page as PwPage } from "playwright";
import type { Page as PptrPage } from "puppeteer";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
// browser.js first: it sits at the top of the backend import cycle.
import "./browser.js";
import { closeBrowserPools, PlaywrightBackend } from "./backend/playwright.js";
import { PuppeteerBackend } from "./backend/puppeteer.js";
import { buildContextOptions } from "./browser.js";
import { installEgressRouteGuard } from "./egress.js";
import { acceptLanguageFor } from "./identity.js";
import {
  applyStealth,
  applyStealthIdentity,
  clientHintRewriter,
  formatBrandHeader,
  greasedBrands,
  parseChromeVersion,
  resolveStealthIdentity,
  type InitScriptTarget,
} from "./stealth.js";

let server: Server;
let port = 0;
const seen: Array<{ path: string; headers: IncomingHttpHeaders }> = [];
const executablePath = process.env.EGRESS_TEST_CHROMIUM || undefined;

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = req.url ?? "/";
    if (path === "/favicon.ico") {
      res.writeHead(404);
      res.end();
      return;
    }
    seen.push({ path, headers: req.headers });
    const acceptCh = { "accept-ch": "Sec-CH-UA-Full-Version-List, Sec-CH-UA-Arch, Sec-CH-UA-Platform-Version, Sec-CH-UA-Bitness" };
    if (path === "/worker.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end("fetch('/from-worker')");
      return;
    }
    res.writeHead(200, { "content-type": "text/html", ...acceptCh });
    if (path === "/page") res.end("<title>page</title><script>fetch('/sub'); new Worker('/worker.js')</script>");
    else if (path === "/opener") res.end("<script>window.open('/popup')</script>");
    else res.end(`<title>${path}</title>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  if (executablePath && !process.env.PUPPETEER_EXECUTABLE_PATH) process.env.PUPPETEER_EXECUTABLE_PATH = executablePath;
});

afterAll(async () => {
  await closeBrowserPools();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const origin = (): string => `http://127.0.0.1:${port}`;

afterEach(() => vi.unstubAllEnvs());

interface InPage {
  ua: string;
  platform: string;
  brands: Array<{ brand: string; version: string }>;
  uadPlatform: string;
  high: { fullVersionList: Array<{ brand: string; version: string }>; uaFullVersion: string; architecture: string; platformVersion: string };
  webgl: { vendor: string; renderer: string } | null;
  langs: string[];
}

const PROBE = `(async () => {
  const uad = navigator.userAgentData;
  const high = await uad.getHighEntropyValues(['fullVersionList', 'uaFullVersion', 'architecture', 'platformVersion']);
  let webgl = null;
  try {
    const gl = document.createElement('canvas').getContext('webgl');
    // Unmasked vendor/renderer need the debug extension in a real browser (the legacy
    // getParameter spoof answered without it).
    if (gl && gl.getExtension('WEBGL_debug_renderer_info')) webgl = { vendor: gl.getParameter(37445), renderer: gl.getParameter(37446) };
  } catch (e) {}
  return { ua: navigator.userAgent, platform: navigator.platform, brands: uad.brands, uadPlatform: uad.platform, high, webgl, langs: Array.from(navigator.languages) };
})()`;

/** The shared coherence assertions, given the version the running browser reports. */
function assertCoherent(fullVersion: string, probe: InPage, paths: string[]): void {
  const full = parseChromeVersion(fullVersion)!;
  const major = Number(full.split(".")[0]);
  const expected = greasedBrands(major, full);
  const os = probe.uadPlatform;
  expect(probe.ua).toMatch(new RegExp(`Chrome/${major}\\.0\\.0\\.0 Safari/537\\.36$`));
  expect(probe.ua).not.toMatch(/Headless/);
  expect(probe.brands).toEqual(expected.brands);
  expect(probe.high.fullVersionList).toEqual(expected.fullVersionList);
  expect(probe.high.uaFullVersion).toBe(full);
  // navigator.platform, the UA's OS token and userAgentData.platform name the same OS.
  const token = os === "macOS" ? /Macintosh/ : os === "Windows" ? /Windows NT/ : /X11; Linux/;
  expect(probe.ua).toMatch(token);
  expect(probe.platform).toBe(os === "macOS" ? "MacIntel" : os === "Windows" ? "Win32" : "Linux x86_64");
  if (probe.webgl) {
    // WebGL is plausible for the OS/CPU: Apple GPUs only on arm Macs, D3D only on Windows.
    if (/Apple/.test(probe.webgl.renderer)) expect(os === "macOS" && probe.high.architecture === "arm").toBe(true);
    if (/Direct3D|D3D11/.test(probe.webgl.renderer)) expect(os).toBe("Windows");
    expect(probe.webgl.vendor).toMatch(/^Google Inc\. \(/);
  }
  // navigator.languages is a bare language list; the header is the same list with
  // Chrome's q-values. (q-values passed into the CDP override leak into navigator.languages.)
  expect(probe.langs.join(",")).not.toMatch(/;q=/);
  for (const path of paths) {
    const req = seen.find((s) => s.path === path);
    expect(req, `request ${path} seen`).toBeDefined();
    const h = req!.headers;
    expect(h["user-agent"], path).toBe(probe.ua);
    if (path === "/page") expect(h["accept-language"], path).toBe(acceptLanguageFor(probe.langs));
    expect(h["sec-ch-ua"], path).toBe(formatBrandHeader(expected.brands));
    expect(h["sec-ch-ua-mobile"], path).toBe("?0");
    expect(h["sec-ch-ua-platform"], path).toBe(`"${os}"`);
    if (h["sec-ch-ua-full-version-list"] !== undefined) {
      expect(h["sec-ch-ua-full-version-list"], path).toBe(formatBrandHeader(expected.fullVersionList));
    }
    if (h["sec-ch-ua-arch"] !== undefined) expect(h["sec-ch-ua-arch"], path).toBe(`"${probe.high.architecture}"`);
    if (h["sec-ch-ua-platform-version"] !== undefined) expect(h["sec-ch-ua-platform-version"], path).toBe(`"${probe.high.platformVersion}"`);
  }
}

describe("stealth identity in real Chromium — Playwright, owned context with the CDP guard", () => {
  it("derives UA, Sec-CH-UA*, userAgentData, platform and WebGL from the running browser", async (ctx) => {
    const browser = await chromium.launch({ executablePath }).catch(() => null);
    if (!browser) ctx.skip();
    try {
      const identity = await resolveStealthIdentity(browser!);
      const context = await browser!.newContext(buildContextOptions({ userAgent: identity.userAgent }));
      await applyStealth(context as unknown as InitScriptTarget, true, {}, Math.random, identity);
      await applyStealthIdentity(context, identity);
      await installEgressRouteGuard(context, {
        allowPrivate: false,
        trustedAddresses: ["127.0.0.1"],
        requestHeaders: clientHintRewriter(identity),
      });
      const page = await context.newPage();
      seen.length = 0;
      await page.goto(`${origin()}/first`);
      await page.goto(`${origin()}/page`);
      await page.waitForTimeout(500);
      const popup = context.waitForEvent("page");
      await page.goto(`${origin()}/opener`);
      await (await popup).waitForLoadState();
      const probe = (await page.evaluate(PROBE)) as InPage;
      assertCoherent(browser!.version(), probe, ["/first", "/page", "/sub", "/opener", "/popup", "/worker.js", "/from-worker"]);

      // Chrome's own GREASE list (a bare context, no overrides) matches the derived one
      // apart from the product brand, when the build reports three brands.
      const bare = await browser!.newContext();
      const barePage = await bare.newPage();
      seen.length = 0;
      await barePage.goto(`${origin()}/bare`);
      const native = String(seen.find((x) => x.path === "/bare")?.headers["sec-ch-ua"] ?? "");
      await bare.close();
      const entries = native.split(", ");
      const product = entries.map((e) => /^"([^"]+)"/.exec(e)?.[1]).find((b) => b && b !== "Chromium" && !b.startsWith("Not"));
      if (product && entries.length === 3) {
        const full = parseChromeVersion(browser!.version())!;
        expect(native).toBe(formatBrandHeader(greasedBrands(Number(full.split(".")[0]), full, product).brands));
      }
    } finally {
      await browser!.close();
    }
  }, 60_000);
});

describe("stealth identity in real Chromium — Playwright backend", () => {
  it("presents a coherent identity on the page and its requests", async (ctx) => {
    vi.stubEnv("HYPERCRAWL_ALLOW_PRIVATE_NETWORK", "1");
    let opened: Awaited<ReturnType<PlaywrightBackend["openDrivable"]>> | null = null;
    try {
      opened = await new PlaywrightBackend().openDrivable({});
    } catch {
      ctx.skip();
    }
    const page = opened!.rawPage as PwPage;
    try {
      seen.length = 0;
      await page.goto(`${origin()}/first`);
      await page.goto(`${origin()}/page`);
      await page.waitForTimeout(500);
      const probe = (await page.evaluate(PROBE)) as InPage;
      assertCoherent(page.context().browser()!.version(), probe, ["/first", "/page", "/sub"]);
    } finally {
      await opened!.close();
    }
  }, 60_000);
});

describe("stealth identity in real Chromium — Puppeteer backend", () => {
  it("presents a coherent identity on the page and its requests", async (ctx) => {
    vi.stubEnv("HYPERCRAWL_ALLOW_PRIVATE_NETWORK", "1");
    let opened: Awaited<ReturnType<PuppeteerBackend["openDrivable"]>> | null = null;
    try {
      opened = await new PuppeteerBackend().openDrivable({});
    } catch {
      ctx.skip();
    }
    const page = opened!.rawPage as PptrPage;
    try {
      const version = await page.browser().version();
      seen.length = 0;
      await page.goto(`${origin()}/first`);
      await page.goto(`${origin()}/page`);
      await new Promise((r) => setTimeout(r, 500));
      const probe = (await page.evaluate(PROBE)) as InPage;
      assertCoherent(version, probe, ["/first", "/page", "/sub"]);
    } finally {
      await opened!.close();
    }
  }, 60_000);
});

