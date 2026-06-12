import { chromium, type Browser, type LaunchOptions, type Page } from "playwright";
import { applyStealth, applyEvalShim, type InitScriptTarget } from "./stealth.js";
import { parseProxyUrl, resolveProxyUrl, reportEnvProxyResult } from "./proxy.js";
import { looksBlocked } from "./escalate.js";
import { solverFromEnv, solveCaptchaOnPage, buildAdvanceExpression, type SolvablePage } from "./captcha.js";

/**
 * Returns chromium launch args needed for headless Linux VMs (e.g. Docker, GCP).
 * When `HYPERCRAWL_BROWSER_NOSANDBOX` is set to any non-empty value, appends
 * `--no-sandbox` and `--disable-dev-shm-usage` so chromium can launch without a
 * user namespace sandbox. Accepts a `base` list so callers can merge with their
 * own args; pure and injectable for unit tests.
 */
export function serverBrowserArgs(
  env: Record<string, string | undefined> = process.env,
  base: string[] = [],
): string[] {
  if (env.HYPERCRAWL_BROWSER_NOSANDBOX) {
    return [...base, "--no-sandbox", "--disable-dev-shm-usage"];
  }
  return base.length ? [...base] : [];
}

/**
 * Structural shape of a Playwright storageState (authed session).
 * Defined locally so core never depends on cli for the cookie/session types.
 */
export interface StorageState {
  cookies: unknown[];
  origins: unknown[];
}

// Chromium's default headless User-Agent contains "HeadlessChrome", which common
// WAFs/bot filters reject outright (e.g. Cal eProcure returns HTTP 403). Present
// a realistic desktop-Chrome UA by default so ordinary public pages load.
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/**
 * A single interactive step performed after the page loads, before its HTML is
 * captured. Enables crawling SPA/search portals (e.g. Cal eProcure) that only
 * render results after a click or form submit.
 */
export type CrawlAction =
  | { type: "click"; selector: string; timeoutMs?: number }
  | { type: "fill"; selector: string; value: string; timeoutMs?: number }
  | { type: "waitForSelector"; selector: string; timeoutMs?: number }
  | { type: "waitForTimeout"; ms: number };

/** Minimal page surface the action runner needs (Playwright's Page satisfies it). */
export interface ActionablePage {
  click(selector: string, opts?: { timeout?: number }): Promise<void>;
  fill(selector: string, value: string, opts?: { timeout?: number }): Promise<void>;
  waitForSelector(selector: string, opts?: { timeout?: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
}

/** Run interactive steps in order. Each step propagates its error (fail-fast). */
export async function runActions(page: ActionablePage, actions: CrawlAction[]): Promise<void> {
  for (const a of actions) {
    switch (a.type) {
      case "click":
        await page.click(a.selector, { timeout: a.timeoutMs ?? 10000 });
        break;
      case "fill":
        await page.fill(a.selector, a.value, { timeout: a.timeoutMs ?? 10000 });
        break;
      case "waitForSelector":
        await page.waitForSelector(a.selector, { timeout: a.timeoutMs ?? 15000 });
        break;
      case "waitForTimeout":
        await page.waitForTimeout(a.ms);
        break;
    }
  }
}

export interface FetchOptions {
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
  timeoutMs?: number;
  launch?: LaunchOptions;
  /** When provided, the page runs in a context seeded with this authed session. */
  storageState?: StorageState;
  /** Override the default realistic User-Agent (e.g. to spoof a specific client). */
  userAgent?: string;
  /** Interactive steps to run after load, before capturing HTML (click/fill/wait). */
  actions?: CrawlAction[];
  /** Inject anti-bot stealth init scripts (default on; false / HYPERCRAWL_STEALTH=0 to disable). */
  stealth?: boolean;
  /** Route through this proxy URL (http/https/socks5, optional user:pass@). Falls back to
   *  HYPERCRAWL_PROXY / HYPERCRAWL_PROXIES env when omitted. */
  proxy?: string;
  /** Wait for an in-browser JS challenge (AWS WAF / Cloudflare) to self-solve before
   *  capturing. Default on; set false to capture immediately. */
  solveChallenge?: boolean;
  /** Max time to wait for a JS challenge to resolve (ms, default 20000). */
  challengeTimeoutMs?: number;
  /** Opt-in PAID visible-CAPTCHA solving (reCAPTCHA/hCaptcha/Turnstile) via the configured
   *  solver (HYPERCRAWL_CAPTCHA_API_KEY). Off by default — each solve costs money. */
  solveCaptcha?: boolean;
  /**
   * Inject a pre-constructed Browser (e.g. a fake in tests). When omitted, a real
   * chromium browser is launched and closed automatically.
   */
  browser?: Browser;
}

/** Minimal page surface the challenge waiter reads (Playwright's Page satisfies it). */
export interface ChallengePage {
  content(): Promise<string>;
  waitForTimeout(ms: number): Promise<void>;
}

export interface ChallengeOptions {
  /** Default true. When false, returns the current content without waiting. */
  enabled?: boolean;
  /** Max total wait (ms, default 20000). */
  timeoutMs?: number;
  /** Poll interval (ms, default 1500). */
  intervalMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
}

export interface ChallengeResult {
  solved: boolean;
  html: string;
}

/**
 * Many sites (AWS WAF, Cloudflare managed-challenge) serve a tiny JS proof-of-work
 * interstitial first; a real browser runs it, earns a token cookie, and reloads to the
 * real page. Capturing at domcontentloaded grabs the interstitial. This polls the page
 * content until it no longer {@link looksBlocked} (the challenge resolved) or the budget
 * elapses. Near-zero cost on normal pages: one content() read, not blocked, return.
 */
export async function waitForChallengeResolved(
  page: ChallengePage,
  opts: ChallengeOptions = {},
): Promise<ChallengeResult> {
  let html = await page.content();
  if (opts.enabled === false) return { solved: !looksBlocked(html), html };
  if (!looksBlocked(html)) return { solved: true, html };

  const timeoutMs = opts.timeoutMs ?? 20000;
  const intervalMs = opts.intervalMs ?? 1500;
  const now = opts.now ?? Date.now;
  const start = now();
  while (now() - start < timeoutMs) {
    await page.waitForTimeout(intervalMs);
    html = await page.content();
    if (!looksBlocked(html)) return { solved: true, html };
  }
  return { solved: false, html };
}

export async function withBrowser<T>(fn: (b: Browser) => Promise<T>, launch?: LaunchOptions): Promise<T> {
  const args = serverBrowserArgs(process.env, launch?.args ?? []);
  const browser = await chromium.launch({ headless: true, ...launch, args });
  try {
    return await fn(browser);
  } finally {
    await browser.close();
  }
}

/**
 * Build the realistic browser-context options shared by every context we open
 * (single-page fetch, paginated fetch, and the drivable agent page): a non-headless
 * desktop-Chrome UA, en-US locale, a 1366x900 viewport, an Accept-Language header,
 * and an optional authed storageState. Centralized so all code paths present the
 * same fingerprint. The public StorageState type is structural; the cast to
 * Playwright's strict options happens only here at the boundary.
 */
function buildContextOptions(opts: {
  userAgent?: string;
  storageState?: StorageState | unknown;
  proxyUrl?: string;
}): Parameters<Browser["newContext"]>[0] {
  // Route through a residential/rotating proxy when one is configured (the caller has
  // already resolved the URL via resolveProxyUrl) so requests don't originate from a
  // flagged datacenter IP. No proxy key is added when none resolves.
  const proxy = parseProxyUrl(opts.proxyUrl);
  return {
    userAgent: opts.userAgent ?? DEFAULT_USER_AGENT,
    locale: "en-US",
    viewport: { width: 1366, height: 900 },
    extraHTTPHeaders: { "Accept-Language": "en-US,en;q=0.9" },
    ...(proxy ? { proxy } : {}),
    ...(opts.storageState ? { storageState: opts.storageState } : {}),
  } as Parameters<Browser["newContext"]>[0];
}

/** Playwright navigation wait strategies, narrowest to broadest. */
export type WaitUntil = "load" | "domcontentloaded" | "networkidle";

/** Minimal navigation surface the fallback navigator needs (Playwright's Page satisfies it). */
export interface NavigablePage {
  goto(url: string, opts: { waitUntil: WaitUntil; timeout: number }): Promise<unknown>;
}

/** True for a Playwright navigation TimeoutError (name === "TimeoutError"). */
function isNavigationTimeout(err: unknown): boolean {
  return err instanceof Error && err.name === "TimeoutError";
}

/**
 * Navigate with a resilient wait strategy. `networkidle` is ideal for capturing
 * XHR-driven data, but ad/analytics-heavy pages (e.g. IMDb) never reach network-idle
 * and Playwright throws a TimeoutError after the budget — losing the whole fetch even
 * though the DOM rendered long ago. When an explicit `networkidle` navigation times
 * out, retry once with `domcontentloaded` (which resolves immediately on the now-loaded
 * page) so we still capture the rendered HTML. Non-idle waits and non-timeout errors
 * (DNS, connection refused) propagate unchanged.
 */
export async function gotoWithFallback(
  page: NavigablePage,
  url: string,
  opts: { waitUntil: WaitUntil; timeout: number },
): Promise<void> {
  try {
    await page.goto(url, opts);
  } catch (err) {
    if (opts.waitUntil === "networkidle" && isNavigationTimeout(err)) {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: opts.timeout });
      return;
    }
    throw err;
  }
}

// Open a realistic context, navigate, run any interactive actions, then hand the
// live page to `capture`. Centralizes UA/session/action setup so single-page and
// paginated fetches share one code path.
async function withContextPage<T>(
  browser: Browser,
  url: string,
  opts: FetchOptions,
  capture: (page: Page) => Promise<T>,
): Promise<T> {
  const goto = {
    waitUntil: opts.waitUntil ?? ("domcontentloaded" as const),
    timeout: opts.timeoutMs ?? 30000,
  };

  // Resolve the proxy ONCE (rotating the env pool a single step per fetch) so we can
  // both seed the context with it and report its outcome back to the circuit-breaker.
  const proxyUrl = resolveProxyUrl(opts.proxy);

  // Always run in a context with a realistic UA + headers (defeats naive WAF/bot
  // blocks). storageState is merged in when an authed session is supplied.
  const contextOpts = buildContextOptions({
    userAgent: opts.userAgent,
    storageState: opts.storageState,
    proxyUrl,
  });
  const context = await browser.newContext(contextOpts);
  try {
    // Inject anti-bot stealth before any navigation so the page presents like a real
    // desktop browser (default on; opt out via stealth:false / HYPERCRAWL_STEALTH=0).
    await applyStealth(context as unknown as InitScriptTarget, opts.stealth);
    // Shim esbuild's __name helper so functions passed to page.evaluate run in-browser
    // (required under tsx in production; e.g. the agent's read_page snapshot).
    await applyEvalShim(context as unknown as InitScriptTarget);
    const page = await context.newPage();
    await gotoWithFallback(page as unknown as NavigablePage, url, goto);
    if (opts.actions?.length) {
      await runActions(page as unknown as ActionablePage, opts.actions);
    }
    // Let an in-browser JS challenge (AWS WAF / Cloudflare) self-solve before capturing.
    await waitForChallengeResolved(page as unknown as ChallengePage, {
      enabled: opts.solveChallenge,
      ...(opts.challengeTimeoutMs !== undefined ? { timeoutMs: opts.challengeTimeoutMs } : {}),
    });
    // Opt-in PAID captcha solving: only when explicitly requested AND a solver key is set.
    // solveCaptchaOnPage no-ops when no captcha is present, so a non-captcha page costs nothing.
    if (opts.solveCaptcha) {
      const solver = solverFromEnv();
      if (solver) {
        try {
          const res = await solveCaptchaOnPage(page as unknown as SolvablePage, solver);
          if (res.solved) {
            await (page as unknown as SolvablePage).evaluate(buildAdvanceExpression());
            await waitForChallengeResolved(page as unknown as ChallengePage, {
              ...(opts.challengeTimeoutMs !== undefined ? { timeoutMs: opts.challengeTimeoutMs } : {}),
            });
          }
        } catch {
          // best-effort — fall through and capture whatever we have
        }
      }
    }
    const result = await capture(page);
    // Feed the proxy outcome back to the env rotation pool's circuit-breaker: a blocked
    // capture (HTML that still looksBlocked — 403/challenge stub) counts as a failure so
    // a bad residential exit eventually trips out of rotation; anything else is a success.
    const blocked = typeof result === "string" && looksBlocked(result);
    reportEnvProxyResult(proxyUrl, !blocked);
    return result;
  } catch (err) {
    // Navigation/proxy errors (timeout, connection refused/reset) are the strongest
    // signal a proxy exit is dead — report the failure before propagating.
    reportEnvProxyResult(proxyUrl, false);
    throw err;
  } finally {
    await context.close();
  }
}

export async function fetchRenderedHtml(url: string, opts: FetchOptions = {}): Promise<string> {
  const run = (browser: Browser) => withContextPage(browser, url, opts, (page) => page.content());
  return opts.browser ? run(opts.browser) : withBrowser(run, opts.launch);
}

/** Options for {@link withDrivablePage}. */
export interface DrivablePageOptions {
  /** Inject a Browser (e.g. a fake in tests). When omitted, a real chromium browser is launched. */
  browser?: Browser;
  /** Launch options used only when `browser` is omitted. */
  launch?: LaunchOptions;
  /** Override the default realistic User-Agent. */
  userAgent?: string;
  /** Seed the context with an authed session (from the encrypted session store). */
  storageState?: StorageState | unknown;
  /** Inject anti-bot stealth init scripts (default on; false / HYPERCRAWL_STEALTH=0 to disable). */
  stealth?: boolean;
  /** Route through this proxy URL (http/https/socks5, optional user:pass@). Falls back to
   *  HYPERCRAWL_PROXY / HYPERCRAWL_PROXIES env when omitted. */
  proxy?: string;
}

/** A live, caller-owned drivable page plus a teardown handle. */
export interface DrivablePage {
  /** The open Playwright page. NOT auto-closed — the caller owns its lifecycle. */
  page: Page;
  /** Tear down the context (and the browser when this call launched it). */
  close: () => Promise<void>;
}

/**
 * Open a realistic browser context (same UA/viewport/extraHTTPHeaders + optional
 * storageState as the fetch helpers) and a page inside it, and hand them back to
 * the caller WITHOUT auto-closing. The agent's PageDriver drives this live page;
 * the caller MUST call `close()` to release the context (and the browser, if one
 * was launched here). Inject `browser` to reuse an existing one (it is left open
 * by `close()`); omit it to launch+own a chromium that `close()` also tears down.
 */
export async function withDrivablePage(opts: DrivablePageOptions = {}): Promise<DrivablePage> {
  const ownsBrowser = !opts.browser;
  const launchArgs = serverBrowserArgs(process.env, opts.launch?.args ?? []);
  const browser = opts.browser ?? (await chromium.launch({ headless: true, ...opts.launch, args: launchArgs }));
  try {
    const context = await browser.newContext(
      buildContextOptions({
        userAgent: opts.userAgent,
        storageState: opts.storageState,
        proxyUrl: resolveProxyUrl(opts.proxy),
      }),
    );
    await applyStealth(context as unknown as InitScriptTarget, opts.stealth);
    // Shim esbuild's __name helper so functions passed to page.evaluate run in-browser
    // (required under tsx in production; e.g. the agent's read_page snapshot).
    await applyEvalShim(context as unknown as InitScriptTarget);
    const page = await context.newPage();
    const close = async (): Promise<void> => {
      await context.close();
      if (ownsBrowser) await browser.close();
    };
    return { page, close };
  } catch (err) {
    if (ownsBrowser) await browser.close();
    throw err;
  }
}

/** How to walk a multi-page result set (e.g. a PrimeFaces/PeopleSoft paginator). */
export interface PaginateOptions {
  /** Selector for the "next page" control. */
  nextSelector: string;
  /** Hard cap on pages collected (default 10). */
  maxPages?: number;
  /** Pause after each next-click to let the page settle (ms, default 3000). */
  waitMs?: number;
}

/**
 * Collect content across pages: capture, then while there is a next page and the
 * cap is not hit, advance and capture again. Pure (no browser dependency) so the
 * loop logic is unit-testable; the real fetch wires Playwright calls into the
 * callbacks.
 */
export async function collectPages(
  capture: () => Promise<string>,
  hasNext: () => Promise<boolean>,
  advance: () => Promise<void>,
  maxPages = 10,
): Promise<string[]> {
  const limit = Math.max(1, maxPages);
  const pages: string[] = [];
  for (let i = 0; i < limit; i++) {
    pages.push(await capture());
    if (i === limit - 1) break;
    if (!(await hasNext())) break;
    await advance();
  }
  return pages;
}

/** Like fetchRenderedHtml but walks a paginator, returning one HTML string per page. */
export async function fetchRenderedPages(
  url: string,
  opts: FetchOptions & { paginate: PaginateOptions },
): Promise<string[]> {
  const { nextSelector, maxPages = 10, waitMs = 3000 } = opts.paginate;
  const run = (browser: Browser) =>
    withContextPage(browser, url, opts, async (page) => {
      const next = () => page.locator(nextSelector).first();
      const hasNext = async (): Promise<boolean> => {
        if ((await next().count()) === 0) return false;
        if (!(await next().isVisible().catch(() => false))) return false;
        return !(await next().isDisabled().catch(() => false));
      };
      const advance = async (): Promise<void> => {
        await next().click();
        await page.waitForTimeout(waitMs);
      };
      return collectPages(() => page.content(), hasNext, advance, maxPages);
    });
  return opts.browser ? run(opts.browser) : withBrowser(run, opts.launch);
}
