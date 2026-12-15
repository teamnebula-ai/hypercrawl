import { assertNoLinkedInStorageState } from "../linkedin-session.js";
/**
 * PuppeteerBackend — the stealth/anti-bot escalation backend.
 *
 * Uses `puppeteer-extra` + `puppeteer-extra-plugin-stealth` (the de-facto evasion
 * stack) for launch + page, and brings the Puppeteer runtime to parity with the
 * Playwright path on the dimensions Batch 1 covers: proxy (launch `--proxy-server`
 * + `page.authenticate` for user:pass), authed sessions (`StorageState.cookies` →
 * `page.setCookie`; `StorageState.origins` → per-origin localStorage seeding via
 * `evaluateOnNewDocument`), a realistic UA/viewport/headers/locale fingerprint, the
 * esbuild `__name` eval shim, and the headless flag.
 *
 * Crucially, the shared engine pipeline (challenge wait, actions, captcha, content,
 * proxy feedback) runs unchanged over an adapter that maps the engine's structural
 * surfaces onto Puppeteer's APIs, including methods absent from modern Puppeteer.
 */

import type { Browser, Page, CookieParam, Viewport } from "puppeteer";
import { serverBrowserArgs, type StorageState } from "../browser.js";
import {
  clientHintRewriter,
  puppeteerIdentityScripts,
  resolveStealthIdentity,
  type StealthIdentity,
} from "../stealth.js";
import { parseProxyUrl } from "../proxy.js";
import type { BrowserBackend, EnginePage, OpenPageSpec, OpenedPage } from "./types.js";
import type { OpenedDrivablePage } from "./driver-types.js";
import { setTimeout as delay } from "node:timers/promises";
import { installEgressRouteGuard } from "../egress.js";
import { specIdentity, type BrowserIdentity } from "../identity.js";

// `puppeteer-extra` is a plugin host that wraps the base `puppeteer` module. The stealth
// plugin is registered ONCE at module load for the default (stealth-on) path; when a job
// asks for stealth:false we launch the bare `puppeteer` module instead so the plugin's
// evasions are not applied. `use()` is idempotent per plugin name, so a single register
// is correct and avoids double-application.
//
// Two evasions are replaced by HyperCrawl's derived identity (stealth.ts): the plugin's
// user-agent-override builds its own brand list (and raced our setUserAgent), and its
// webgl.vendor reports one fixed Intel GPU whatever the OS. Both now come from the one
// StealthIdentity so UA, Sec-CH-UA, userAgentData, platform and WebGL agree.
//
// Two more are replaced by native values (P7.4 W2, measured): navigator.languages comes
// from the identity's language list via CDP setUserAgentOverride (the plugin's fixed
// ['en-US','en'] contradicts a non-English identity), and the plugin's
// hardwareConcurrency=4 getter contradicted the worker scope, which reports the host's
// real cores.
export const PUPPETEER_REPLACED_EVASIONS: readonly string[] = [
  "user-agent-override",
  "webgl.vendor",
  "navigator.languages",
  "navigator.hardwareConcurrency",
];
// puppeteer-extra and its stealth plugin are loaded on the first stealth launch, not at
// import: they cost ~100 ms and most processes (the MCP server at start-up) never launch one.
type StealthLauncher = ReturnType<(typeof import("puppeteer-extra"))["default"]["use"]>;
let stealthPuppeteer: Promise<StealthLauncher> | undefined;
function loadStealthPuppeteer(): Promise<StealthLauncher> {
  stealthPuppeteer ??= (async () => {
    const [{ default: puppeteerExtra }, { default: StealthPlugin }] = await Promise.all([
      import("puppeteer-extra"),
      import("puppeteer-extra-plugin-stealth"),
    ]);
    const stealthPlugin = StealthPlugin();
    for (const evasion of PUPPETEER_REPLACED_EVASIONS) stealthPlugin.enabledEvasions?.delete(evasion);
    return puppeteerExtra.use(stealthPlugin);
  })().catch((err: unknown) => {
    stealthPuppeteer = undefined;
    throw err;
  });
  return stealthPuppeteer;
}
// The plain runtime (no stealth plugin) for the stealth:false path. Imported lazily so we
// only pull it in when a job opts out of stealth.
type PuppeteerModule = typeof import("puppeteer");

// Keep page setup in memory; child tabs must authenticate before the caller navigates.
const tabPreparers = new WeakMap<Page, (page: Page) => Promise<void>>();

/** Open a tab in the same context and inherit the backend's per-page setup. */
export async function newPuppeteerTab(source: Page): Promise<Page> {
  const page = await source.browserContext().newPage();
  const prepare = tabPreparers.get(source);
  if (!prepare) return page;
  try {
    await prepare(page);
    tabPreparers.set(page, prepare);
    return page;
  } catch (err) {
    await page.close().catch(() => {});
    throw err;
  }
}

/**
 * A localStorage origin entry from a Playwright-shaped storageState. Declared locally
 * (StorageState.origins is `unknown[]`) so the seeding code is type-checked.
 */
interface OriginEntry {
  origin: string;
  localStorage: Array<{ name: string; value: string }>;
}

/** Normalize one stored cookie into Puppeteer's CookieParam shape (defensive + lossless). */
function toCookieParam(raw: unknown): CookieParam | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.name !== "string" || typeof c.value !== "string") return null;
  const out: CookieParam = { name: c.name, value: c.value };
  if (typeof c.domain === "string") out.domain = c.domain;
  if (typeof c.path === "string") out.path = c.path;
  if (typeof c.secure === "boolean") out.secure = c.secure;
  if (typeof c.httpOnly === "boolean") out.httpOnly = c.httpOnly;
  // Playwright uses -1 as the session-cookie sentinel for `expires`; Puppeteer treats an
  // absent `expires` as a session cookie, so we drop the sentinel rather than forward it.
  if (typeof c.expires === "number" && c.expires >= 0) out.expires = c.expires;
  // sameSite casing: Playwright/Puppeteer both use "Strict"|"Lax"|"None" but stored data
  // may arrive lowercase from other sources — normalize to Puppeteer's CookieSameSite.
  const ss = normalizeSameSite(c.sameSite);
  if (ss) out.sameSite = ss;
  return out;
}

/** Map any-cased sameSite to Puppeteer's "Strict"|"Lax"|"None" (undefined when unknown). */
function normalizeSameSite(value: unknown): "Strict" | "Lax" | "None" | undefined {
  if (typeof value !== "string") return undefined;
  switch (value.toLowerCase()) {
    case "strict":
      return "Strict";
    case "lax":
      return "Lax";
    case "none":
      return "None";
    default:
      return undefined;
  }
}

/**
 * Build the per-origin init script that seeds localStorage BEFORE site scripts run.
 * Kept as a STRING expression (not a TS function passed to evaluate) for the same
 * bundler-proofing reason as the eval shim: esbuild/tsx rewrite named functions with
 * `__name` refs that don't exist in the browser. The script guards on `location.origin`
 * so each origin's entries are written only on the matching origin.
 */
function buildLocalStorageInitScript(entry: OriginEntry): string {
  const payload = JSON.stringify({ origin: entry.origin, items: entry.localStorage });
  return (
    `(function(arg){try{` +
    `if(location.origin!==arg.origin)return;` +
    `for(var i=0;i<arg.items.length;i++){` +
    `try{localStorage.setItem(arg.items[i].name,arg.items[i].value);}catch(e){}` +
    `}}catch(e){}})(${payload})`
  );
}

/** Adapt the capture surface; modern Puppeteer has no fill or waitForTimeout. */
export function createEnginePage(page: Page): EnginePage {
  return {
    goto: (url, opts) => page.goto(url, {
      ...opts,
      waitUntil: opts.waitUntil === "networkidle" ? "networkidle0" : opts.waitUntil,
    }),
    click: async (selector, opts) => {
      const element = await page.waitForSelector(selector, opts);
      if (!element) throw new Error(`Element not found: ${selector}`);
      try { await element.click(); } finally { await element.dispose(); }
    },
    fill: async (selector, value, opts) => {
      const element = await page.waitForSelector(selector, opts);
      if (!element) throw new Error(`Element not found: ${selector}`);
      try {
        await element.focus();
        await element.evaluate(el => {
          const node = el as unknown as { tagName: string; isContentEditable?: boolean; select?(): void };
          if (node.tagName === "INPUT" || node.tagName === "TEXTAREA") {
            node.select?.();
            return;
          }
          // Contenteditable (what Playwright's fill accepts): select its contents.
          if (node.isContentEditable) {
            const dom = globalThis as unknown as {
              document: { createRange(): { selectNodeContents(n: unknown): void } };
              getSelection(): { removeAllRanges(): void; addRange(r: unknown): void } | null;
            };
            const range = dom.document.createRange();
            range.selectNodeContents(el);
            const selection = dom.getSelection();
            selection?.removeAllRanges();
            selection?.addRange(range);
            return;
          }
          throw new Error("fill requires an input, textarea, or contenteditable element");
        });
        await page.keyboard.press("Backspace");
        if (value) await element.type(value);
      } finally { await element.dispose(); }
    },
    waitForSelector: (selector, opts) => page.waitForSelector(selector, opts),
    waitForTimeout: ms => delay(ms),
    content: () => page.content(),
    url: () => page.url(),
    title: () => page.title(),
    // Captcha solving and the shared challenge pipeline call evaluate with an expression string.
    evaluate: (expression: string) => page.evaluate(expression),
    on: (event, handler) => { page.on(event, handler); },
    off: (event, handler) => { page.off(event, handler); },
  };
}

export class PuppeteerBackend implements BrowserBackend {
  readonly id = "puppeteer" as const;

  async open(spec: OpenPageSpec): Promise<OpenedPage> {
    assertNoLinkedInStorageState(spec.storageState);
    const { browser, page } = await this.launchAndPreparePage(spec);
    const enginePage = createEnginePage(page);
    return {
      page: enginePage,
      close: async (): Promise<void> => {
        // Puppeteer has no separate "context" to close on the default browser; closing
        // the browser tears down the page too (open() launched the browser).
        await browser.close();
      },
    };
  }

  /**
   * Open a realistic stealth Puppeteer page for the drive/agent + learn paths and hand it
   * back WITHOUT navigating or auto-closing (the caller drives + owns its lifecycle). Reuses
   * the SAME context setup as `open` (Batch 1: stealth launcher, proxy + authenticate, UA/
   * viewport/headers/locale fingerprint, the __name eval shim, and authed-session seeding)
   * via `launchAndPreparePage`, so a puppeteer agent/learn page looks identical to a
   * puppeteer capture page on the wire. Returns the concrete Puppeteer `Page` for the agent
   * adapter to wrap (see `OpenedDrivablePage` for the core/agent split rationale).
   */
  async openDrivable(spec: OpenPageSpec): Promise<OpenedDrivablePage> {
    assertNoLinkedInStorageState(spec.storageState);
    const { browser, page } = await this.launchAndPreparePage(spec);
    const enginePage = createEnginePage(page);
    return {
      page: enginePage,
      rawPage: page,
      close: async (): Promise<void> => {
        await browser.close();
      },
    };
  }

  /**
   * The shared Puppeteer launch + page-preparation sequence used by BOTH `open` (capture)
   * and `openDrivable` (drive/agent + learn). It launches the stealth (or bare, when
   * `stealth:false`) Puppeteer runtime with the resolved proxy/server args, then prepares a
   * page with the proxy auth, realistic fingerprint, eval shim, and authed session — exactly
   * the Batch 1 `open` setup, factored out so the drivable path is byte-for-byte the same
   * context as a capture page (the only difference between the two callers is who navigates
   * and when the browser closes). On any failure after launch the browser is torn down
   * before propagating so it never leaks.
   */
  private async launchAndPreparePage(spec: OpenPageSpec): Promise<{ browser: Browser; page: Page }> {
    const headless = spec.headless ?? true;
    const stealth = spec.stealth ?? true;

    // Proxy: Puppeteer takes the proxy server as a launch arg (--proxy-server=host:port,
    // scheme+host+port only); credentials go through page.authenticate, not the arg. We
    // reuse parseProxyUrl so the host:port + userinfo split matches the Playwright path.
    const parsedProxy = parseProxyUrl(spec.proxyUrl);
    // Chromium takes the bypass list as its own launch arg. Playwright sets it from
    // `proxy.bypass`; on this path we pass it explicitly so a Puppeteer job reaches
    // .gov/.mil direct too, instead of the vendor's 403 on CONNECT.
    const proxyArgs = parsedProxy
      ? [
          `--proxy-server=${parsedProxy.server}`,
          ...(parsedProxy.bypass ? [`--proxy-bypass-list=${parsedProxy.bypass}`] : []),
        ]
      : [];

    // serverBrowserArgs appends --no-sandbox/--disable-dev-shm-usage on the headless
    // server (HYPERCRAWL_BROWSER_NOSANDBOX), merged with caller launchArgs + the proxy arg.
    const args = serverBrowserArgs(process.env, [...(spec.launchArgs ?? []), ...proxyArgs]);

    // stealth-on uses puppeteer-extra (plugin registered on first use); stealth-off uses
    // the bare puppeteer module so the plugin's evasions are not applied.
    const launcher = stealth ? await loadStealthPuppeteer() : ((await import("puppeteer")).default as PuppeteerModule["default"]);
    const browser = (await launcher.launch({ headless, args })) as Browser;

    try {
      // One identity per browser, derived from the running build (browser.version() /
      // userAgent()), shared by every tab it opens.
      const bid = specIdentity(spec);
      const identity = await resolveStealthIdentity(browser, {
        ...(spec.userAgent !== undefined ? { userAgent: spec.userAgent } : {}),
        profile: bid.profile,
        languages: bid.languages,
      });
      const page = await browser.newPage();
      await this.preparePage(page, spec, parsedProxy, true, identity, stealth, bid);
      tabPreparers.set(page, (child) => this.preparePage(child, spec, parsedProxy, false, identity, stealth, bid));
      return { browser, page };
    } catch (err) {
      // Avoid leaking the browser if setup fails before we hand back close().
      await browser.close();
      throw err;
    }
  }

  private async preparePage(
    page: Page,
    spec: OpenPageSpec,
    parsedProxy: ReturnType<typeof parseProxyUrl>,
    seedStorageState: boolean,
    identity: StealthIdentity,
    stealth: boolean,
    bid: BrowserIdentity,
  ): Promise<void> {
    // Authenticate to the proxy when the URL carried user:pass (must precede navigation).
    if (parsedProxy?.username) {
      await page.authenticate({
        username: parsedProxy.username,
        password: parsedProxy.password ?? "",
      });
    }

    // Realistic fingerprint: the derived UA with matching userAgentMetadata (Chrome then
    // emits coherent Sec-CH-UA headers and navigator.userAgentData) and navigator.platform,
    // viewport, locale (via Accept-Language), extra headers.
    await page.setUserAgent({
      userAgent: identity.userAgent,
      ...(identity.chromeLike ? { userAgentMetadata: identity.metadata } : {}),
      platform: identity.navigatorPlatform,
    });
    if (stealth) {
      for (const script of puppeteerIdentityScripts(identity)) await page.evaluateOnNewDocument(script);
    }
    // navigator.languages + Accept-Language natively from the identity (the CDP override
    // takes acceptLanguage; Puppeteer's setUserAgent does not), the Intl locale and the
    // timezone. Best effort on pages without a CDP session (test fakes).
    const cdpPage = page as unknown as { createCDPSession?: () => Promise<{ send(m: string, p?: object): Promise<unknown> }> };
    let cdpSession: { send(m: string, p?: object): Promise<unknown> } | undefined;
    if (typeof cdpPage.createCDPSession === "function") {
      const session = (cdpSession = await cdpPage.createCDPSession());
      await session.send("Emulation.setUserAgentOverride", {
        userAgent: identity.userAgent,
        acceptLanguage: identity.languages.join(","),
        platform: identity.navigatorPlatform,
        ...(identity.chromeLike ? { userAgentMetadata: identity.metadata } : {}),
      });
      await session.send("Emulation.setLocaleOverride", { locale: bid.locale }).catch(() => {});
    }
    if (bid.timezoneId && typeof page.emulateTimezone === "function") await page.emulateTimezone(bid.timezoneId);
    // An explicit viewport (vision loop) is passed through as given; the identity's carries its DPR.
    const viewport: Viewport = spec.viewport ? { ...spec.viewport } : { ...bid.viewport, deviceScaleFactor: bid.deviceScaleFactor };
    await page.setViewport(viewport);
    // setViewport leaves window.screen at the headless default (800x600, smaller than
    // the viewport): re-send the same metrics with the identity's screen.
    if (cdpSession) {
      await cdpSession
        .send("Emulation.setDeviceMetricsOverride", {
          width: viewport.width,
          height: viewport.height,
          deviceScaleFactor: viewport.deviceScaleFactor ?? 1,
          mobile: false,
          screenWidth: bid.screen.width,
          screenHeight: bid.screen.height,
        })
        .catch(() => {});
    }
    const headers = { ...(spec.extraHTTPHeaders ?? {}) };
    if (headers["Accept-Language"] === undefined) headers["Accept-Language"] = bid.acceptLanguage;
    if (Object.keys(headers).length > 0) {
      await page.setExtraHTTPHeaders(headers);
    }

    // esbuild __name identity shim, injected before any navigation so future in-page
    // `evaluate` with named functions works (parity with the Playwright applyEvalShim).
    await page.evaluateOnNewDocument(
      "globalThis.__name=globalThis.__name||function(f){return f};",
    );

    // Egress policy: refuse private/loopback/metadata destinations on every request and
    // redirect hop this tab makes (no-op under HYPERCRAWL_ALLOW_PRIVATE_NETWORK=1).
    await installEgressRouteGuard(page, { requestHeaders: clientHintRewriter(identity) });

    // Child tabs share cookies and origin localStorage. Reseeding either would overwrite
    // changes made by the live session, so only the initial page loads saved storage.
    if (seedStorageState) await this.seedSession(page, spec.storageState);
  }

  /** Map a Playwright-shaped StorageState onto a Puppeteer page (cookies + localStorage). */
  private async seedSession(page: Page, storageState: StorageState | undefined): Promise<void> {
    if (!storageState) return;

    // Cookies → page.setCookie(...cookies). Normalize each entry (sameSite/expires) and
    // drop any that don't carry the required name/value.
    const cookies = Array.isArray(storageState.cookies)
      ? storageState.cookies.map(toCookieParam).filter((c): c is CookieParam => c !== null)
      : [];
    if (cookies.length > 0) {
      await page.setCookie(...cookies);
    }

    // localStorage origins → a per-origin init script that writes the entries on the
    // matching origin before site scripts run (parity with Playwright's storageState).
    const origins = Array.isArray(storageState.origins) ? storageState.origins : [];
    for (const raw of origins) {
      if (!raw || typeof raw !== "object") continue;
      const o = raw as Record<string, unknown>;
      if (typeof o.origin !== "string" || !Array.isArray(o.localStorage)) continue;
      const items = o.localStorage
        .map((e) => (e && typeof e === "object" ? (e as Record<string, unknown>) : null))
        .filter((e): e is Record<string, unknown> => e !== null)
        .filter((e) => typeof e.name === "string" && typeof e.value === "string")
        .map((e) => ({ name: e.name as string, value: e.value as string }));
      if (items.length === 0) continue;
      await page.evaluateOnNewDocument(buildLocalStorageInitScript({ origin: o.origin, localStorage: items }));
    }
  }

  /**
   * The Chromium Puppeteer launches, or null when unset. Puppeteer 25 resolves its own
   * download asynchronously and the install probe is synchronous, so this reports the
   * PUPPETEER_EXECUTABLE_PATH binary HyperCrawl launches with (the VM and the Dockerfile
   * both set it).
   */
  executablePath(): string | null {
    const p = process.env.PUPPETEER_EXECUTABLE_PATH?.trim();
    return p || null;
  }
}
