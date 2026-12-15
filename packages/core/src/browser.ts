import { recordApiTraffic, type CapturedResponse, type ResponseEmitter } from "./network.js";
import { admitIpRoyalProxy, IpRoyalAdmissionError } from "./iproyal-budget.js";
import { mayRouteAroundIpRoyal } from "./iproyal-hosts.js";
import { meterProxiedPage } from "./proxy-usage.js";
import type { StorageState } from "@hypercrawl/shared";
import { assertNoLinkedInStorageState, isLinkedInUrl, LINKEDIN_PROFILE_REQUIRED } from "./linkedin-session.js";
import type { Browser, LaunchOptions, Page } from "playwright";
import { loadPlaywright } from "./playwright-load.js";
import { isIP } from "node:net";
import {
  applyStealth,
  applyEvalShim,
  applyStealthIdentity,
  stealthIdentityReady,
  clientHintRewriter,
  fallbackIdentity,
  resolveStealthIdentity,
  stealthEnabled,
  type InitScriptTarget,
  type StealthIdentity,
} from "./stealth.js";
import { installEgressRouteGuard, markExternalBrowser } from "./egress.js";
import {
  parseProxyUrl,
  resolveProxyUrl,
  reportEnvProxyResult,
  isProxyTunnelFailure,
  shouldBypassProxy,
  configuredEgressIsIpRoyal,
} from "./proxy.js";
import { looksBlocked } from "./escalate.js";
import { contentWaitEnabled, waitForMainContent } from "./content-wait.js";
import { challengeKind, challengeWaitMs, staticBlockWaitMs } from "./challenge-kind.js";
import { solverFromEnv, solveCaptchaOnPage, buildAdvanceExpression, type SolvablePage } from "./captcha.js";
import { resolveBackend, getBackend } from "./backend/registry.js";
import type { BackendId, EnginePage, OpenPageSpec } from "./backend/types.js";
import { defaultBrowserIdentity, identityViewportOptions, type BrowserIdentity } from "./identity.js";
import { chromiumChannel, launchWithChannelFallback, withStealthLaunchArgs } from "./stealth-launch.js";

/** Playwright's full Chromium path (channel "chromium"), or null. */
async function safeChromiumPath(): Promise<string | null> {
  try {
    return (await loadPlaywright()).chromium.executablePath() || null;
  } catch {
    return null;
  }
}

/**
 * Resolve a proxy the same way as today, but when IPRoyal cannot take the job
 * (paused, reserve, or a cooled-down IPRoyal-only pool) fall back to direct for
 * ordinary hosts. Pinned exits and Instagram / X / Reddit / LinkedIn still fail.
 */
async function resolveAdmittedProxy(
  explicit: string | undefined,
  opts: { url?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<string | undefined> {
  const env = opts.env ?? process.env;
  const routeAround = mayRouteAroundIpRoyal({ url: opts.url, explicitProxy: explicit });
  let proxyUrl: string | undefined;
  try {
    proxyUrl = resolveProxyUrl(explicit, env);
  } catch (err) {
    if (!routeAround || !configuredEgressIsIpRoyal(env)) throw err;
    return undefined;
  }
  try {
    await admitIpRoyalProxy(proxyUrl, env);
    return proxyUrl === "" ? undefined : proxyUrl;
  } catch (err) {
    if (!(err instanceof IpRoyalAdmissionError) || !routeAround) throw err;
    return undefined;
  }
}

/**
 * Count an IPRoyal page's bytes ([hypercrawl:proxy-bytes]). `route` says which door:
 * a caller-pinned exit or the shared pool. No-op off IPRoyal.
 */
function meterPage(page: unknown, proxyUrl: string | undefined, explicit: string | undefined, url: string, feature: string) {
  return meterProxiedPage(page, {
    proxyUrl,
    url,
    defaults: { feature, route: explicit?.trim() ? "pinned" : "pool" },
  });
}

/** Run the meter's finish when a drivable page closes, before the browser goes away. */
function closeWithMeter(close: () => Promise<void>, finish: () => Promise<void>): () => Promise<void> {
  return async () => {
    await finish();
    await close();
  };
}

/** Re-export so existing `@hypercrawl/core` importers keep working. */
export type { StorageState };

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

// Chromium's default headless User-Agent contains "HeadlessChrome", which common
// WAFs/bot filters reject outright (e.g. Cal eProcure returns HTTP 403). Every context
// presents a realistic desktop-Chrome UA DERIVED FROM THE RUNNING BROWSER (its real
// major version and OS; see stealth.ts resolveStealthIdentity), with matching Sec-CH-UA
// headers and navigator.userAgentData. This constant is only the fallback when no
// browser can be asked (test fakes): the bundled Chromium's version on this host.
export const DEFAULT_USER_AGENT: string = fallbackIdentity().userAgent;

/**
 * What the stealth identity takes from a browser identity: its seeded device profile
 * (instead of a per-context random draw) and its languages, plus an explicit UA. Without
 * an identity the host default identity is used, so locale, languages, header, screen
 * and device all come from one consistent bundle.
 */
export function stealthInputsFor(opts: { userAgent?: string; identity?: BrowserIdentity }): {
  userAgent?: string;
  profile: BrowserIdentity["profile"];
  languages: string[];
} {
  const id = opts.identity ?? defaultBrowserIdentity();
  return { ...(opts.userAgent !== undefined ? { userAgent: opts.userAgent } : {}), profile: id.profile, languages: id.languages };
}

/**
 * After a context exists: stealth init scripts from the identity's profile, the
 * identity pushed into Chrome per page (UA + userAgentMetadata), and the egress guard
 * (which also normalizes Sec-CH-UA headers on every request it continues).
 */
async function prepareOwnedContext(context: unknown, identity: StealthIdentity, stealth: boolean | undefined): Promise<void> {
  await applyStealth(context as InitScriptTarget, stealth, process.env, Math.random, identity);
  await applyStealthIdentity(context, identity);
  await applyEvalShim(context as InitScriptTarget);
  await installEgressRouteGuard(context, { requestHeaders: clientHintRewriter(identity) });
}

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
  /**
   * The account's browser identity (seeded device, viewport, screen, DPR, locale,
   * timezone, Accept-Language). Omitted: the host default identity.
   */
  identity?: BrowserIdentity;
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
  /** Max time to wait for a JS challenge to resolve (ms, default HYPERCRAWL_CHALLENGE_WAIT_MS = 8000). */
  challengeTimeoutMs?: number;
  /** Opt-in PAID visible-CAPTCHA solving (reCAPTCHA/hCaptcha/Turnstile) via the configured
   *  solver (HYPERCRAWL_CAPTCHA_API_KEY). Off by default — each solve costs money. */
  solveCaptcha?: boolean;
  /**
   * Inject a pre-constructed Browser (e.g. a fake in tests). When omitted, a real
   * chromium browser is launched and closed automatically. The injected browser is
   * always used on the Playwright path as-is (it bypasses backend selection), so
   * existing tests keep working unchanged.
   */
  browser?: Browser;
  /**
   * Which browser runtime to run this capture on: "playwright" (default) or "puppeteer"
   * (puppeteer-extra-plugin-stealth escalation). Resolves via resolveBackend:
   * explicit option -> HYPERCRAWL_BACKEND env -> "playwright".
   */
  backend?: BackendId;
  /** Run a real (non-headless) window. Default true (headless). */
  headless?: boolean;
  /** Cancel navigation/capture and close the owned page context. */
  signal?: AbortSignal;
  /**
   * Drop images, fonts, media and known tracker/chat/consent hosts before they load
   * (see {@link leanLoadBlocks}). For metered proxy loads that only need the HTML:
   * never set it on a load whose screenshot or visuals matter.
   */
  leanLoad?: boolean;
  /**
   * Called with the HTTP status of each main-frame document response. The last call
   * is the status of the captured document (after a solved JS challenge reloads, that
   * is the reload's status, not the challenge's 403). Lets block detection see a
   * 403/429/503 behind a normal-looking body.
   */
  onDocumentStatus?: (status: number) => void;
  /**
   * Record the page's JSON/GraphQL XHR/fetch traffic during this capture and hand it
   * over once the capture completes (single-pass API learning in acquire()).
   */
  onApiResponses?: (captured: CapturedResponse[]) => void;
}

/** Report main-frame document statuses to `onStatus`; never throws into the page's event loop. */
function observeDocumentStatus(page: unknown, onStatus: ((status: number) => void) | undefined): void {
  if (!onStatus) return;
  const p = page as Partial<ProxyFeedbackPage>;
  if (typeof p.on !== "function" || typeof p.mainFrame !== "function") return;
  p.on("response", (response: ProxyFeedbackResponse) => {
    try {
      const request = response.request();
      if (request.isNavigationRequest() && request.frame() === p.mainFrame!()) onStatus(response.status());
    } catch {
      // A detached frame or a backend without these accessors: status stays unknown.
    }
  });
}

/** Minimal page surface the challenge waiter reads (Playwright's Page satisfies it). */
export interface ChallengePage {
  content(): Promise<string>;
  waitForTimeout(ms: number): Promise<void>;
}

export interface ChallengeOptions {
  /** Default true. When false, returns the current content without waiting. */
  enabled?: boolean;
  /** Max total wait (ms). Default HYPERCRAWL_CHALLENGE_WAIT_MS (8000). */
  timeoutMs?: number;
  /** A block page that stays unchanged this long is given up on (ms). Default HYPERCRAWL_STATIC_BLOCK_WAIT_MS (3000). */
  staticTimeoutMs?: number;
  /** Poll interval (ms, default 1500). */
  intervalMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
  /**
   * Wait up to `timeoutMs` for the page's network to go idle; true when it did. When given,
   * a static block page (not a self-solving challenge) that has stopped changing on an idle
   * network is given up on at once instead of after `staticTimeoutMs`: nothing more is
   * coming. Polls are then at least {@link QUIET_POLL_MS} apart. A busy network, or no
   * signal, keeps the fixed interval and the static window.
   */
  networkIdle?: (timeoutMs: number) => Promise<boolean>;
}

/** Minimum gap between content reads while waiting on the network-idle signal (ms). */
export const QUIET_POLL_MS = 250;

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
  // A challenge can redirect immediately after DOMContentLoaded. Playwright's
  // content() rejects during that brief navigation; wait for the new document
  // rather than treating a normal redirect as a failed browser open.
  const readContent = async (): Promise<string> => {
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        return await page.content();
      } catch (err) {
        if (!/page is navigating and changing the content/i.test((err as Error).message) || attempt === 49) {
          throw err;
        }
        await page.waitForTimeout(100);
      }
    }
    throw new Error("page content remained unavailable after navigation");
  };
  let html = await readContent();
  if (opts.enabled === false) return { solved: !looksBlocked(html), html };
  if (!looksBlocked(html)) return { solved: true, html };

  // Waiting only helps a challenge that solves itself, or a page still filling in. A block page
  // that stops changing (a captcha gate, a denial page) is given up on after `staticTimeoutMs`.
  const timeoutMs = opts.timeoutMs ?? challengeWaitMs();
  const staticTimeoutMs = opts.staticTimeoutMs ?? staticBlockWaitMs();
  const intervalMs = opts.intervalMs ?? 1500;
  const now = opts.now ?? Date.now;
  const start = now();
  let lastChange = start;
  let previous = fingerprint(html);
  let kind = challengeKind(html);
  while (now() - start < timeoutMs) {
    // A static block only changes when the page itself still loads something: wait for the
    // network to go idle (bounded by the interval) rather than a fixed sleep.
    let idle = false;
    if (kind === "static" && opts.networkIdle) {
      [idle] = await Promise.all([opts.networkIdle(intervalMs).catch(() => false), page.waitForTimeout(QUIET_POLL_MS)]);
    } else {
      await page.waitForTimeout(intervalMs);
    }
    html = await readContent();
    if (!looksBlocked(html)) return { solved: true, html };
    const current = fingerprint(html);
    if (current !== previous) {
      previous = current;
      lastChange = now();
      kind = challengeKind(html);
      continue;
    }
    if (kind === "static" && (idle || now() - lastChange >= staticTimeoutMs)) break;
  }
  return { solved: false, html };
}

/** The page without scripts or markup spacing, so a rotating token does not look like progress. */
function fingerprint(html: string): string {
  return html.replace(/<script\b[\s\S]*?<\/script>/gi, "").replace(/\s+/g, " ");
}

/**
 * Endpoint of an already-running Chromium to drive instead of launching one.
 *
 * `HYPERCRAWL_BROWSER_CDP` (or the `cdpUrl` option) points at a browser started
 * with `--remote-debugging-port`. Set, we attach to that browser and use its
 * real profile; unset, everything launches as before.
 *
 * The reason this exists is narrow and worth stating: some sites bind a session
 * to the browser that created it and reject the same cookies replayed anywhere
 * else, so copying a session into a fresh context cannot work no matter how
 * good the fingerprint is. Attaching to the browser that already holds the
 * session sidesteps that, because there is nothing to replay.
 */
export function resolveCdpUrl(cdpUrl?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = (cdpUrl ?? env.HYPERCRAWL_BROWSER_CDP ?? "").trim();
  return raw || undefined;
}

/**
 * Attach to a running browser over CDP.
 *
 * Deliberately does NOT close the browser afterwards — it belongs to whoever
 * started it, and closing a person's own browser out from under them because a
 * crawl finished is not ours to do. Only contexts we open are cleaned up.
 */
export async function attachBrowser(cdpUrl: string): Promise<Browser> {
  try {
    const { chromium } = await loadPlaywright();
    const browser = await chromium.connectOverCDP(cdpUrl);
    // Never intercept at a person's browser target (every one of their tabs).
    // The DevTools URL lets a page-scope guard auto-attach to that tab's popups, frames
    // and workers (paused until guarded) without touching the person's other tabs.
    markExternalBrowser(browser, cdpUrl);
    return browser;
  } catch (err) {
    throw new Error(
      `could not attach to a browser at ${cdpUrl}. Start one with ` +
        `--remote-debugging-port=<port> and confirm the port is reachable. ` +
        `Underlying error: ${(err as Error).message}`,
    );
  }
}

export async function withBrowser<T>(
  fn: (b: Browser) => Promise<T>,
  launch?: LaunchOptions & { cdpUrl?: string; stealth?: boolean },
): Promise<T> {
  const cdpUrl = resolveCdpUrl(launch?.cdpUrl);
  if (cdpUrl) {
    const browser = await attachBrowser(cdpUrl);
    try {
      return await fn(browser);
    } finally {
      // Detach, never close: the browser is the user's.
      await browser.close().catch(() => {});
    }
  }
  const args = withStealthLaunchArgs(serverBrowserArgs(process.env, launch?.args ?? []), stealthEnabled(launch?.stealth), DEFAULT_USER_AGENT);
  const headless = launch?.headless ?? true;
  // `stealth` and `cdpUrl` are ours, not Playwright launch options.
  const { stealth: _stealth, cdpUrl: _cdp, ...pwLaunch } = launch ?? {};
  const channel = (launch?.channel ?? launch?.executablePath) ? undefined : chromiumChannel(headless, { fullChromiumPath: await safeChromiumPath(), purpose: "anonymous" });
  const { chromium } = await loadPlaywright();
  const browser = await launchWithChannelFallback(
    (o) => chromium.launch({ ...pwLaunch, ...o }),
    { headless, args, ...(launch?.channel ? { channel: launch.channel } : channel ? { channel } : {}) },
  );
  try {
    return await fn(browser);
  } finally {
    await browser.close();
  }
}

/**
 * Build the realistic browser-context options shared by every context we open
 * (single-page fetch, paginated fetch, and the drivable agent page): a non-headless
 * desktop-Chrome UA, and the identity's locale, timezone, Accept-Language, viewport,
 * screen and pixel ratio (all native context options, no JS patching), plus an
 * optional authed storageState. Without an identity the host default identity is
 * used. An explicit `viewport` (the vision loop) wins over the identity's. Centralized so all code paths present the
 * same fingerprint. The public StorageState type is structural; the cast to
 * Playwright's strict options happens only here at the boundary.
 */
export function buildContextOptions(opts: {
  userAgent?: string;
  storageState?: StorageState | unknown;
  proxyUrl?: string;
  identity?: BrowserIdentity;
  viewport?: { width: number; height: number };
}): Parameters<Browser["newContext"]>[0] {
  assertNoLinkedInStorageState(opts.storageState);
  // Route through a residential/rotating proxy when one is configured (the caller has
  // already resolved the URL via resolveProxyUrl) so requests don't originate from a
  // flagged datacenter IP. No proxy key is added when none resolves.
  const proxy = parseProxyUrl(opts.proxyUrl);
  return {
    userAgent: opts.userAgent ?? DEFAULT_USER_AGENT,
    ...identityViewportOptions(opts.identity ?? defaultBrowserIdentity(), opts.viewport),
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
 * Cap for the first `networkidle` attempt inside {@link gotoWithFallback}.
 * Full `timeout` spent on idle (then again on the fallback) can exceed MCP /
 * HTTP client budgets before the DOM fallback ever runs (#230 prospeo/graco).
 */
export const NETWORKIDLE_ATTEMPT_MS = 10_000;

/**
 * Navigate with a resilient wait strategy. `networkidle` is ideal for capturing
 * XHR-driven data, but ad/analytics-heavy pages (e.g. IMDb) never reach network-idle
 * and Playwright throws a TimeoutError after the budget — losing the whole fetch even
 * though the DOM rendered long ago. When an explicit `networkidle` navigation times
 * out, retry once with `domcontentloaded` (which resolves immediately on the now-loaded
 * page) so we still capture the rendered HTML. Non-idle waits and non-timeout errors
 * (DNS, connection refused) propagate unchanged.
 *
 * The idle attempt uses `min(timeout, NETWORKIDLE_ATTEMPT_MS)` so fallback still has
 * budget inside typical MCP gateway deadlines (~30s).
 */
export async function gotoWithFallback(
  page: NavigablePage,
  url: string,
  opts: { waitUntil: WaitUntil; timeout: number },
): Promise<void> {
  if (isLinkedInUrl(url)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  const idleTimeout =
    opts.waitUntil === "networkidle"
      ? Math.min(opts.timeout, NETWORKIDLE_ATTEMPT_MS)
      : opts.timeout;
  try {
    await page.goto(url, { waitUntil: opts.waitUntil, timeout: idleTimeout });
  } catch (err) {
    if (opts.waitUntil === "networkidle" && isNavigationTimeout(err)) {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: opts.timeout });
      return;
    }
    throw err;
  }
}

/**
 * Build the backend-neutral OpenPageSpec from FetchOptions + an already-resolved proxy
 * URL. Mirrors buildContextOptions' fingerprint defaults (UA/viewport/Accept-Language/
 * locale) so the spec a backend realizes is identical to the Playwright context options.
 */
function buildOpenSpec(opts: FetchOptions, proxyUrl: string | undefined): OpenPageSpec {
  return {
    headless: opts.headless ?? true,
    ...(opts.launch?.args ? { launchArgs: opts.launch.args } : {}),
    ...(opts.userAgent !== undefined ? { userAgent: opts.userAgent } : {}),
    // Viewport, locale, timezone and Accept-Language come from the identity (the
    // backend falls back to the host default identity when none is given).
    ...(opts.identity ? { identity: opts.identity } : {}),
    ...(proxyUrl !== undefined ? { proxyUrl } : {}),
    ...(opts.storageState !== undefined ? { storageState: opts.storageState } : {}),
    ...(opts.stealth !== undefined ? { stealth: opts.stealth } : {}),
  };
}

/**
 * The shared capture pipeline, run over a live page (Playwright or Puppeteer) that
 * satisfies the engine's structural surfaces: run any interactive actions, let an
 * in-browser JS challenge self-solve, optionally solve a paid captcha, then hand the
 * page to `capture`. Backend-agnostic — it never touches a Playwright-specific API.
 * Proxy feedback is reported by the callers (which own the resolved proxyUrl).
 */
async function runCapturePipeline<T>(
  page: EnginePage,
  opts: FetchOptions,
  capture: (page: EnginePage) => Promise<T>,
  deadlineAt?: number,
): Promise<T> {
  if (opts.actions?.length) {
    await runActions(page, opts.actions);
  }
  // Let an in-browser JS challenge (AWS WAF / Cloudflare) self-solve before capturing.
  await waitForChallengeResolved(page, {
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
          await waitForChallengeResolved(page, {
            ...(opts.challengeTimeoutMs !== undefined ? { timeoutMs: opts.challengeTimeoutMs } : {}),
          });
        }
      } catch {
        // best-effort — fall through and capture whatever we have
      }
    }
  }
  // A page that is still an empty body or an app shell gets a bounded chance to render its
  // content before it is captured (HYPERCRAWL_CONTENT_WAIT). Content pages pay one text probe.
  if (contentWaitEnabled()) {
    await waitForMainContent(page, {
      url: typeof page.url === "function" ? page.url() : undefined,
      ...(deadlineAt !== undefined ? { deadlineAt } : {}),
    });
  }
  return capture(page);
}

function capturedHtml(result: unknown): string | null {
  if (typeof result === "string") return result;
  if (
    typeof result === "object" &&
    result !== null &&
    "html" in result &&
    typeof (result as { html?: unknown }).html === "string"
  ) {
    return (result as { html: string }).html;
  }
  return null;
}

/**
 * The injected-Playwright-browser capture path (the test escape hatch). Opens a
 * realistic Playwright context inside the supplied browser (same UA/session/proxy as
 * today), runs the shared capture pipeline, reports proxy feedback, and closes the
 * context. Kept byte-for-byte equivalent to the prior inline path so existing tests
 * that pass `opts.browser` continue to assert `browser.newContext(...)` exactly.
 */
async function withContextPage<T>(
  browser: Browser,
  url: string,
  opts: FetchOptions,
  capture: (page: EnginePage) => Promise<T>,
): Promise<T> {
  opts.signal?.throwIfAborted();
  const goto = {
    waitUntil: opts.waitUntil ?? ("domcontentloaded" as const),
    timeout: opts.timeoutMs ?? 30000,
  };

  // Resolve the proxy ONCE (rotating the env pool a single step per fetch) so we can
  // both seed the context with it and report its outcome back to the circuit-breaker.
  const proxyUrl = await resolveAdmittedProxy(opts.proxy, { url });

  const identity = await resolveStealthIdentity(browser, stealthInputsFor(opts));
  const contextOpts = buildContextOptions({
    userAgent: identity.userAgent,
    storageState: opts.storageState,
    proxyUrl,
    ...(opts.identity ? { identity: opts.identity } : {}),
  });
  const context = await browser.newContext(contextOpts);
  let finishMeter: (() => Promise<void>) | undefined;
  const abort = () => { void context.close().catch(() => {}); };
  opts.signal?.addEventListener("abort", abort, { once: true });
  try {
    // An abort can arrive while newContext() is still opening. EventTarget does
    // not replay an earlier abort to a listener added later, so recheck after
    // ownership transfers to us and let finally close the late context.
    opts.signal?.throwIfAborted();
    await prepareOwnedContext(context, identity, opts.stealth);
    const page = await context.newPage();
    await stealthIdentityReady(context, page);
    finishMeter = await meterPage(page, proxyUrl, opts.proxy, url, "page_fetch");
    observeDocumentStatus(page, opts.onDocumentStatus);
    const apiRecorder = opts.onApiResponses ? recordApiTraffic(page as unknown as ResponseEmitter) : undefined;
    if (opts.leanLoad) await applyLeanLoad(page as unknown as LeanLoadPage, url);
    const navStartedAt = Date.now();
    await gotoWithFallback(page as unknown as NavigablePage, url, goto);
    const result = await runCapturePipeline(page as unknown as EnginePage, opts, capture, navStartedAt + goto.timeout);
    if (apiRecorder) opts.onApiResponses!(await apiRecorder.stop().then(() => apiRecorder.captured));
    // Feed the proxy outcome back to the env rotation pool's circuit-breaker: a blocked
    // capture (HTML that still looksBlocked — 403/challenge stub) counts as a failure so
    // a bad residential exit eventually trips out of rotation; anything else is a success.
    const html = capturedHtml(result);
    const blocked = html !== null && looksBlocked(html);
    reportEnvProxyResult(proxyUrl, !blocked);
    return result;
  } catch (err) {
    // Navigation/proxy errors (timeout, connection refused/reset) are the strongest
    // signal a proxy exit is dead. Caller cancellation says nothing about proxy
    // health, so do not trip the breaker when the request itself stopped.
    if (!opts.signal?.aborted) reportEnvProxyResult(proxyUrl, false);
    throw err;
  } finally {
    opts.signal?.removeEventListener("abort", abort);
    await finishMeter?.();
    await context.close();
  }
}

/**
 * The backendized capture path: resolve the backend (option -> env -> playwright), open
 * a realistic page through it, navigate, run the shared capture pipeline, report proxy
 * feedback, and close. This is where a job actually runs on Puppeteer when requested;
 * the default (playwright) resolution makes it behaviorally identical to today.
 */
async function withBackendPage<T>(
  url: string,
  opts: FetchOptions,
  capture: (page: EnginePage) => Promise<T>,
): Promise<T> {
  opts.signal?.throwIfAborted();
  const goto = {
    waitUntil: opts.waitUntil ?? ("domcontentloaded" as const),
    timeout: opts.timeoutMs ?? 30000,
  };
  const proxyUrl = await resolveAdmittedProxy(opts.proxy, { url });
  const backend = getBackend(resolveBackend(opts.backend));
  const { page, close } = await backend.open(buildOpenSpec(opts, proxyUrl));
  const finishMeter = await meterPage(page, proxyUrl, opts.proxy, url, "page_fetch");
  observeDocumentStatus(page, opts.onDocumentStatus);
  const apiRecorder = opts.onApiResponses ? recordApiTraffic(page as unknown as ResponseEmitter) : undefined;
  const abort = () => { void close().catch(() => {}); };
  opts.signal?.addEventListener("abort", abort, { once: true });
  try {
    // backend.open() may complete after the caller has already disconnected.
    opts.signal?.throwIfAborted();
    if (opts.leanLoad) await applyLeanLoad(page as unknown as LeanLoadPage, url);
    const navStartedAt = Date.now();
    await gotoWithFallback(page, url, goto);
    const result = await runCapturePipeline(page, opts, capture, navStartedAt + goto.timeout);
    if (apiRecorder) opts.onApiResponses!(await apiRecorder.stop().then(() => apiRecorder.captured));
    const html = capturedHtml(result);
    const blocked = html !== null && looksBlocked(html);
    reportEnvProxyResult(proxyUrl, !blocked);
    return result;
  } catch (err) {
    if (!opts.signal?.aborted) reportEnvProxyResult(proxyUrl, false);
    throw err;
  } finally {
    opts.signal?.removeEventListener("abort", abort);
    await finishMeter();
    await close();
  }
}

export interface RenderedDocument {
  html: string;
  finalUrl: string;
}

/** Fetch rendered HTML while preserving the final URL after browser redirects. */
export async function fetchRenderedDocument(
  url: string,
  opts: FetchOptions = {},
): Promise<RenderedDocument> {
  assertNoLinkedInStorageState(opts.storageState);
  if (isLinkedInUrl(url)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  // Injected-browser escape hatch stays on the Playwright path; otherwise route through
  // the resolved backend (default playwright -> unchanged behavior; puppeteer when asked).
  if (opts.browser) {
    return withContextPage(opts.browser, url, opts, async (page) => ({
      html: await page.content(),
      finalUrl: typeof page.url === "function" ? page.url() : url,
    }));
  }
  return withBackendPage(url, opts, async (page) => ({
    html: await page.content(),
    finalUrl: typeof page.url === "function" ? page.url() : url,
  }));
}

/** A rendered page plus its AI-mode aria snapshot (refs `[ref=eN]`), for snapshot reads. */
export interface RenderedSnapshot extends RenderedDocument {
  /** Raw `page.ariaSnapshot({ mode: "ai" })` YAML. */
  aria: string;
  title: string;
}

/**
 * Like {@link fetchRenderedDocument} (same backend, stealth context, proxy admission,
 * challenge wait and actions), but also captures the page's AI-mode aria snapshot.
 * Experimental (HYPERCRAWL_SNAPSHOT reads). Needs a backend whose page has `ariaSnapshot`
 * (Playwright); throws otherwise.
 */
export async function fetchRenderedSnapshot(url: string, opts: FetchOptions = {}): Promise<RenderedSnapshot> {
  assertNoLinkedInStorageState(opts.storageState);
  if (isLinkedInUrl(url)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  const capture = async (page: EnginePage): Promise<RenderedSnapshot> => {
    const p = page as unknown as { ariaSnapshot?: (o: { mode: "ai" }) => Promise<string>; title?: () => Promise<string> };
    if (typeof p.ariaSnapshot !== "function") throw new Error("snapshot reads need the playwright backend (aria snapshots)");
    const [html, aria, title] = await Promise.all([page.content(), p.ariaSnapshot({ mode: "ai" }), p.title ? p.title() : Promise.resolve("")]);
    return { html, aria, title, finalUrl: typeof page.url === "function" ? page.url() : url };
  };
  if (opts.browser) return withContextPage(opts.browser, url, opts, capture);
  return withBackendPage(url, opts, capture);
}

/** A page that can serve a document from a route and take an AI-mode aria snapshot. */
type StaticSnapshotPage = {
  route(url: string, handler: (route: {
    request(): { url(): string; resourceType(): string; method(): string };
    abort(): Promise<void>;
    continue(): Promise<void>;
    fallback?(): Promise<void>;
    fulfill(r: { status: number; contentType: string; body: string }): Promise<void>;
  }) => unknown): Promise<unknown>;
  goto(url: string, o: { waitUntil: "load" | "domcontentloaded"; timeout: number }): Promise<unknown>;
  waitForLoadState?(state: "load", o: { timeout: number }): Promise<void>;
  ariaSnapshot?: (o: { mode: "ai" }) => Promise<string>;
  title(): Promise<string>;
  context?(): { newCDPSession?(page: unknown): Promise<{ send(method: string, params?: unknown): Promise<unknown> }> };
};

/**
 * Already-fetched HTML made inert for a static snapshot: no <script> (or <noscript>, which a
 * no-script page would show instead), no inline event handlers, no javascript: URLs, no
 * meta refresh, no frames or embedded objects. Defence in depth: the snapshot page also runs
 * with JavaScript disabled and its network blocked.
 */
export function inertHtml(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<script\b[^>]*>/gi, "")
    .replace(/<noscript\b[\s\S]*?<\/noscript\s*>/gi, "")
    // Elements with content go up to their own closing tag; <embed> and <frame> are void, and
    // an unclosed opener is dropped on its own so it cannot swallow the rest of the page.
    .replace(/<(iframe|object|portal)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<\/?(?:iframe|frame|object|embed|portal)\b[^>]*>/gi, "")
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh[^>]*>/gi, "")
    .replace(/<(\w[\w:-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g, (_m, tag: string, attrs: string) =>
      `<${tag}${attrs
        .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
        .replace(/(\s(?:href|src|action|formaction|xlink:href)\s*=\s*)(["']?)\s*javascript:[^"'>\s]*\2/gi, "$1$2#$2")}>`);
}

/**
 * The AI-mode aria snapshot of HTML fetched without a browser (snapshot reads: the
 * fetch-first path, or an escalation rung that returns HTML only). The HTML is served to a
 * page at its own URL (so relative links resolve); stylesheets load (through the context's
 * egress guard), so what the page's CSS hides stays out of the tree; every other request is
 * refused, so external scripts, frames, images and further navigations never load. None of the
 * page's own code runs: the HTML is made inert first (`inertHtml`: no scripts, handlers,
 * javascript: URLs, meta refresh or embedded objects) and the page runs with JavaScript
 * disabled. Needs a backend with aria snapshots (Playwright).
 * `styles: false` drops <style> blocks, stylesheet links and stylesheet requests: for pages
 * that ship their content in the HTML but hide it with CSS until their scripts run.
 */
export async function fetchStaticSnapshot(
  url: string,
  html: string,
  opts: FetchOptions & { styles?: boolean } = {},
): Promise<{ aria: string; title: string }> {
  const unstyled = opts.styles === false;
  const inert = inertHtml(html);
  const body = unstyled
    ? inert.replace(/<style\b[\s\S]*?<\/style\s*>/gi, "").replace(/<link\b[^>]*\brel\s*=\s*["']?[^"'>]*stylesheet[^>]*>/gi, "")
    : inert;
  assertNoLinkedInStorageState(opts.storageState);
  if (isLinkedInUrl(url)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  const backend = getBackend(resolveBackend(opts.backend));
  const { page, close } = await backend.open(buildOpenSpec({ ...opts, storageState: undefined }, undefined));
  try {
    const p = page as unknown as StaticSnapshotPage;
    if (typeof p.ariaSnapshot !== "function") throw new Error("snapshot reads need the playwright backend (aria snapshots)");
    // The page's code ran once, in its own navigation; it must not run again here. Fail closed
    // when scripts cannot be switched off.
    const cdp = await p.context?.().newCDPSession?.(page);
    if (!cdp) throw new Error("a static snapshot needs a Chromium page (JavaScript must be disabled)");
    await cdp.send("Emulation.setScriptExecutionDisabled", { value: true });
    let served = false;
    await p.route("**/*", (route) => {
      const req = route.request();
      if (!served && req.resourceType() === "document") {
        served = true;
        return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body }).catch(() => {});
      }
      // Nothing else reaches the network, except (styled snapshots only) GETs of stylesheets,
      // which decide what the page hides.
      if (!unstyled && req.resourceType() === "stylesheet" && req.method() === "GET") return (route.fallback ? route.fallback() : route.continue()).catch(() => {});
      return route.abort().catch(() => {});
    });
    const timeout = Math.min(opts.timeoutMs ?? 15_000, 15_000);
    await p.goto(url, { waitUntil: "domcontentloaded", timeout });
    // Stylesheets decide what is hidden: give them until the load event, briefly.
    await p.waitForLoadState?.("load", { timeout: 3000 }).catch(() => {});
    const [aria, title] = await Promise.all([p.ariaSnapshot({ mode: "ai" }), p.title().catch(() => "")]);
    return { aria, title };
  } finally {
    await close().catch(() => {});
  }
}

export async function fetchRenderedHtml(url: string, opts: FetchOptions = {}): Promise<string> {
  return (await fetchRenderedDocument(url, opts)).html;
}

/**
 * Resource types Path-B / protected social reads can drop without losing GraphQL
 * or embedded HTML data. Prefer this over stylesheet when a screenshot is needed.
 */
export const PATH_B_BLOCK_RESOURCES = ["image", "font", "media"] as const;

/**
 * Resource types to abort before they load, and the shared env default.
 * Empty when unset — Path-B capture seams pass {@link PATH_B_BLOCK_RESOURCES}
 * explicitly so metered proxy sessions stay lean without forcing agent screenshots
 * to drop images.
 */
export function resolveBlockedResources(
  explicit: string[] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (explicit) return explicit;
  const raw = env.HYPERCRAWL_BLOCK_RESOURCES;
  if (!raw) return [];
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

/**
 * URL patterns for CDP Network.setBlockedURLs from resource-type names.
 * Used on the Puppeteer path so blocking coexists with callers that already use
 * setRequestInterception (Instagram API pages).
 */
export function blockedResourceUrlPatterns(blocked: string[]): string[] {
  const urls: string[] = [];
  if (blocked.includes("image")) {
    urls.push(
      "*.jpg*", "*.jpeg*", "*.png*", "*.webp*", "*.gif*", "*.svg*", "*.ico*", "*.avif*",
      "*pbs.twimg.com*", "*media.licdn.com*",
    );
  }
  if (blocked.includes("font")) urls.push("*.woff*", "*.woff2*", "*.ttf*", "*.otf*", "*.eot*");
  if (blocked.includes("media")) {
    urls.push("*.mp4*", "*.m3u8*", "*.webm*", "*.mp3*", "*.m4a*", "*video.twimg.com*");
  }
  if (blocked.includes("stylesheet")) urls.push("*.css*");
  return urls;
}

type ResourceBlockPage = {
  route?: (url: string, handler: (route: {
    request(): { resourceType(): string };
    abort(): Promise<void>;
    continue(): Promise<void>;
    fallback?(): Promise<void>;
  }) => void) => Promise<unknown>;
  createCDPSession?: () => Promise<{
    send: (method: string, params?: unknown) => Promise<unknown>;
  }>;
};

/**
 * Abort the listed resource types before they load. Playwright uses `page.route`;
 * Puppeteer uses CDP `Network.setBlockedURLs` so it does not fight with
 * setRequestInterception. No-op for an empty list.
 */
export async function applyResourceBlocking(
  page: ResourceBlockPage,
  blocked: string[],
): Promise<void> {
  if (blocked.length === 0) return;
  if (typeof page.route === "function") {
    await page.route("**/*", (route) =>
      blocked.includes(route.request().resourceType()) ? route.abort() : (route.fallback ? route.fallback() : route.continue()),
    );
    return;
  }
  const urls = blockedResourceUrlPatterns(blocked);
  if (urls.length === 0 || typeof page.createCDPSession !== "function") return;
  try {
    const session = await page.createCDPSession();
    await session.send("Network.enable");
    await session.send("Network.setBlockedURLs", { urls });
  } catch {
    // Metering / blocking must never fail a read; leave traffic unblocked.
  }
}

/**
 * Hosts whose scripts and beacons a captured page does not need: tag managers,
 * analytics, ad and social pixels, chat widgets, consent banners and social-proof
 * popups. On a metered proxy they were a large share of a heavy page
 * (2026-11-27: about 2.3 of 8.1 MB on one event page). Matched on a dot boundary,
 * so a subdomain counts and a look-alike host does not.
 */
export const LEAN_LOAD_BLOCKED_HOSTS = [
  "googletagmanager.com", "google-analytics.com", "analytics.google.com",
  "doubleclick.net", "googlesyndication.com", "googleadservices.com",
  "connect.facebook.net", "facebook.com/tr", "bat.bing.com", "clarity.ms",
  "hotjar.com", "hotjar.io", "segment.com", "segment.io", "mixpanel.com",
  "amplitude.com", "heap.io", "fullstory.com", "mouseflow.com", "newrelic.com",
  "nr-data.net", "intercom.io", "intercomcdn.com", "tidio.co", "drift.com",
  "crisp.chat", "zdassets.com", "hs-scripts.com", "hs-analytics.net",
  "hsforms.net", "useproof.com", "axept.io", "cookielaw.org", "onetrust.com",
  "cookiebot.com", "usercentrics.eu", "analytics.tiktok.com", "px.ads.linkedin.com",
  "snap.licdn.com", "ads-twitter.com", "static.ads-twitter.com",
] as const;

/**
 * Hosts that serve captcha and bot-challenge widgets. A lean load never touches
 * them, whatever the resource type, so a challenge page can still render.
 */
export const LEAN_LOAD_EXEMPT_HOSTS = [
  "gstatic.com", "recaptcha.net", "hcaptcha.com", "challenges.cloudflare.com",
  "arkoselabs.com", "funcaptcha.com", "perimeterx.net", "px-cdn.net",
  "px-cloud.net", "captcha-delivery.com", "geo.captcha-delivery.com",
] as const;

const LEAN_LOAD_BLOCKED_TYPES = new Set(["image", "font", "media"]);

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** The last two labels of a page's host ("www.segment.com" -> "segment.com"). */
function siteOf(pageUrl: string): string | undefined {
  try {
    return new URL(pageUrl).hostname.toLowerCase().split(".").slice(-2).join(".");
  } catch {
    return undefined;
  }
}

/**
 * Whether a lean load drops this request. Captcha and challenge hosts always pass
 * (checked first); then images, fonts and media, and tracker hosts, are dropped.
 * A tracker host is kept on its own site (`pageUrl`), so crawling segment.com
 * still loads segment.com's scripts.
 */
export function leanLoadBlocks(url: string, resourceType: string, pageUrl?: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (LEAN_LOAD_EXEMPT_HOSTS.some((d) => hostMatches(host, d))) return false;
  if (host === "www.google.com" && parsed.pathname.startsWith("/recaptcha")) return false;
  if (LEAN_LOAD_BLOCKED_TYPES.has(resourceType)) return true;
  const site = pageUrl ? siteOf(pageUrl) : undefined;
  if (site && hostMatches(host, site)) return false;
  return LEAN_LOAD_BLOCKED_HOSTS.some((entry) => {
    const [domain, ...path] = entry.split("/");
    if (!hostMatches(host, domain!)) return false;
    return path.length === 0 || parsed.pathname.startsWith(`/${path.join("/")}`);
  });
}

type LeanLoadPage = {
  route?: (url: string, handler: (route: {
    request(): { url(): string; resourceType(): string };
    abort(): Promise<void>;
    continue(): Promise<void>;
    fallback?(): Promise<void>;
  }) => unknown) => Promise<unknown>;
  createCDPSession?: () => Promise<{ send: (method: string, params?: unknown) => Promise<unknown> }>;
};

/**
 * Install the lean-load filter. Playwright gets the full rule through `page.route`.
 * Puppeteer pages get only the tracker hosts through CDP blocked URLs: URL patterns
 * cannot tell an image from a challenge script, so types stay unfiltered there.
 * A filter that cannot be installed leaves the load unfiltered; it never fails it.
 */
async function applyLeanLoad(page: LeanLoadPage, pageUrl: string): Promise<void> {
  try {
    if (typeof page.route === "function") {
      await page.route("**/*", (route) => {
        const req = route.request();
        // fallback (not continue) so the context-level egress guard still sees the request.
        return (leanLoadBlocks(req.url(), req.resourceType(), pageUrl) ? route.abort() : (route.fallback ? route.fallback() : route.continue())).catch(() => {});
      });
      return;
    }
    if (typeof page.createCDPSession !== "function") return;
    const session = await page.createCDPSession();
    await session.send("Network.enable");
    const site = siteOf(pageUrl);
    await session.send("Network.setBlockedURLs", {
      urls: LEAN_LOAD_BLOCKED_HOSTS
        .filter((d) => !d.includes("/") && !(site && hostMatches(d, site)))
        .flatMap((d) => [`*://${d}/*`, `*://*.${d}/*`]),
    });
  } catch {
    // Filtering is a saving, not a requirement.
  }
}

/** Options for {@link withDrivablePage}. */
export interface DrivablePageOptions {
  /**
   * Reuse a persistent browser profile on disk instead of a fresh throwaway one.
   *
   * Every other path here launches an ephemeral browser and injects cookies into
   * a brand-new context, which presents a machine the site has never seen: no
   * localStorage, no IndexedDB, no accumulated device state, a fresh
   * fingerprint every run. Sites that bind a session to a device treat that as
   * a stolen cookie and terminate it. LinkedIn does exactly this — a valid,
   * unexpired `li_at` injected into a fresh context bought a handful of
   * requests before the session was invalidated server-side and the account
   * was pushed back to a "Welcome back" re-authentication wall.
   *
   * A persistent profile is the same browser every time. State accrues, and the
   * identity stays put across runs.
   *
   * Two caveats worth knowing before reaching for it. A profile directory is a
   * single-writer resource: two runs against one directory corrupt it, so
   * serialise them or give each its own. And a profile copied from another
   * browser brings cookies encrypted under THAT browser's OS keychain entry, so
   * Chromium cannot read them — seed a fresh profile once via `storageState`
   * and let it accumulate, rather than copying somebody else's.
   */
  userDataDir?: string;
  /**
   * Launch a specific Chromium-family binary instead of Playwright's bundled
   * one. Only meaningful with `userDataDir`, and the reason it exists: a
   * profile written by a Chromium fork is only fully readable by that fork.
   */
  executablePath?: string;
  /**
   * Drive a browser that is already running, at this CDP endpoint, using its
   * own profile. Defaults to HYPERCRAWL_BROWSER_CDP. When set, no browser is
   * launched and the signed-in state of that browser is what the page sees.
   */
  cdpUrl?: string;
  /** Injectable attach, for tests. Defaults to a real CDP connection. */
  browserFactory?: (cdpUrl: string) => Promise<Browser>;
  /**
   * Resource types to abort before they load: "image" | "font" | "media" |
   * "stylesheet". Defaults from HYPERCRAWL_BLOCK_RESOURCES (comma-separated).
   * Cuts page weight sharply, which matters on metered residential bandwidth.
   * Do NOT block "stylesheet" when the caller needs a screenshot.
   * Honored on Playwright (`page.route`) and Puppeteer (CDP blocked URLs).
   */
  blockResources?: string[];
  /** Inject a Browser (e.g. a fake in tests). When omitted, a real chromium browser is launched. */
  browser?: Browser;
  /** Launch options used only when `browser` is omitted. */
  launch?: LaunchOptions;
  /** Override the default realistic User-Agent. */
  userAgent?: string;
  /** The account's browser identity (device, viewport, locale, timezone). Omitted: host default. */
  identity?: BrowserIdentity;
  /** Seed the context with an authed session (from the encrypted session store). */
  storageState?: StorageState | unknown;
  /** Inject anti-bot stealth init scripts (default on; false / HYPERCRAWL_STEALTH=0 to disable). */
  stealth?: boolean;
  /** Route through this proxy URL (http/https/socks5, optional user:pass@). Falls back to
   *  HYPERCRAWL_PROXY / HYPERCRAWL_PROXIES env when omitted. */
  proxy?: string;
  /** Run a real (non-headless) window. Default true (headless). */
  headless?: boolean;
  /**
   * Which browser runtime to drive on: "playwright" (default) or "puppeteer". Resolves via
   * resolveBackend (explicit option -> HYPERCRAWL_BACKEND env -> "playwright"). The
   * injected-`browser` escape hatch always stays on the Playwright path regardless of this.
   */
  backend?: BackendId;
  /**
   * Override the page viewport size (Batch 3, additive + OPTIONAL). Defaults to the
   * identity's viewport (host default identity when none) when omitted, so every existing caller is
   * byte-for-byte unchanged. The Computer-Use (vision) loop pins this to the computer
   * tool's `display_width_px` x `display_height_px` so the model's `[x, y]` coordinates
   * map 1:1 onto page pixels with no scaling math. Honored on the backend (`openDrivable`)
   * path; the injected-`browser` escape hatch keeps the fixed fingerprint (tests pass a
   * fake browser and assert on it, and the vision loop never injects a browser).
   */
  viewport?: { width: number; height: number };
}

/** A live, caller-owned drivable page plus a teardown handle. */
export interface DrivablePage {
  /** The open Playwright page. NOT auto-closed — the caller owns its lifecycle. */
  page: Page;
  /** Tear down the context (and the browser when this call launched it). */
  close: () => Promise<void>;
}

interface ProxyFeedbackRequest {
  url(): string;
  isNavigationRequest(): boolean;
  frame(): unknown;
  failure(): { errorText: string } | null;
}

interface ProxyFeedbackResponse {
  url(): string;
  status(): number;
  request(): ProxyFeedbackRequest;
  fromCache?(): boolean;
  fromServiceWorker?(): boolean;
}

interface ProxyFeedbackPage {
  mainFrame(): unknown;
  on(event: "response", listener: (response: ProxyFeedbackResponse) => void): unknown;
  on(event: "requestfailed", listener: (request: ProxyFeedbackRequest) => void): unknown;
}

interface ProxyFeedbackContext {
  on?: (event: string, listener: (value: never) => unknown) => unknown;
}

/** Observe transport outcomes without replaying an action or changing a live exit. */
function observeDrivableProxy(
  initialPage: ProxyFeedbackPage,
  proxyUrl: string | undefined,
  context: ProxyFeedbackContext | undefined,
  backend: BackendId,
): void {
  const proxy = parseProxyUrl(proxyUrl);
  if (!proxy) return;
  // Snapshot the bypass configuration used to open this browser. Direct responses
  // must not reset a proxy's breaker, even if the process env changes later.
  const bypassEnv = { HYPERCRAWL_PROXY_BYPASS: proxy.bypass ?? "" };
  // Playwright removes Chromium's implicit local bypass; Puppeteer retains it
  // unless the configured list explicitly includes <-loopback>.
  const implicitBypass = backend === "puppeteer" &&
    !proxy.bypass?.split(/[;,]/).some((rule) => rule.trim().toLowerCase() === "<-loopback>");
  const proxied = (url: string): boolean => {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
      const ip = isIP(host);
      const local = host === "localhost" || host.endsWith(".localhost") ||
        (ip === 4 && /^(127\.|169\.254\.)/.test(host)) ||
        (ip === 6 && (host === "::1" || /^fe[89ab][0-9a-f]:/.test(host)));
      return /^https?:$/.test(parsed.protocol) && !(implicitBypass && local) && !shouldBypassProxy(url, bypassEnv);
    } catch {
      return false;
    }
  };
  const observed = new WeakSet<object>();
  const attach = (page: ProxyFeedbackPage): void => {
    if (observed.has(page) || typeof page.on !== "function" || typeof page.mainFrame !== "function") return;
    observed.add(page);
    const mainDocument = (request: ProxyFeedbackRequest): boolean => {
      // Playwright can emit a navigation before its frame exists or after it
      // detached. An observer must not throw into the browser's event loop.
      try {
        return request.isNavigationRequest() && request.frame() === page.mainFrame();
      } catch {
        return false;
      }
    };
    page.on("response", (response) => {
      // A target HTTP block says nothing about a dead CONNECT tunnel. Ignore it,
      // while a successful proxied main document clears prior transport failures.
      if (!response.fromCache?.() && !response.fromServiceWorker?.() &&
          mainDocument(response.request()) && proxied(response.url()) && response.status() < 400) {
        reportEnvProxyResult(proxyUrl, true);
      }
    });
    page.on("requestfailed", (request) => {
      if (mainDocument(request) && proxied(request.url()) && isProxyTunnelFailure(request.failure()?.errorText)) {
        reportEnvProxyResult(proxyUrl, false);
      }
    });
  };
  attach(initialPage);
  if (backend === "playwright") {
    context?.on?.("page", attach);
  } else {
    context?.on?.("targetcreated", (target: { type(): string; page(): Promise<ProxyFeedbackPage | null> }) => {
      if (target.type() !== "page") return;
      // A target can close before page() resolves; teardown needs no feedback.
      return target.page().then((page) => { if (page) attach(page); }).catch(() => {});
    });
  }
}

/**
 * Open a realistic browser context (same UA/viewport/extraHTTPHeaders + optional
 * storageState as the fetch helpers) and a page inside it, and hand them back to
 * the caller WITHOUT auto-closing. The agent's PageDriver drives this live page;
 * the caller MUST call `close()` to release the context (and the browser, if one
 * was launched here).
 *
 * Two paths:
 *  - Injected `browser` (the test/reuse escape hatch): the inline Playwright path,
 *    byte-for-byte as before — open a context in the supplied browser, apply stealth +
 *    the eval shim, and return its page. The supplied browser is left OPEN by `close()`
 *    (only the context is torn down). This preserves existing `withDrivablePage` tests.
 *  - No `browser`: route through the resolved backend's `openDrivable` (default
 *    "playwright" -> behaviorally identical to the old launch+context path; "puppeteer"
 *    when a job asks for it). The backend launches+owns the browser, so its `close()`
 *    tears down both the context/page and the browser.
 *
 * Either way the returned `page` is a Playwright `Page` on the playwright path. The
 * puppeteer path returns a Puppeteer page through the same `DrivablePage.page` field
 * (the agent adapter, wired in the next task, wraps it); existing playwright callers are
 * unaffected.
 */
export async function withDrivablePage(opts: DrivablePageOptions = {}): Promise<DrivablePage> {
  assertNoLinkedInStorageState(opts.storageState);
  // Attach to a browser that is already running, and drive ITS profile.
  //
  // The subtle part, and the whole reason this path is separate: on a
  // CDP-attached browser `newContext()` opens a fresh, isolated context that
  // shares none of the profile's cookies. Using it would put us back to an
  // anonymous session — the exact problem attaching was meant to solve. The
  // signed-in state lives in the browser's EXISTING default context, so we
  // reuse `contexts()[0]` and never create one.
  const cdpUrl = resolveCdpUrl(opts.cdpUrl);
  if (cdpUrl && !opts.browser) {
    // A CDP-attached browser drives its OWN already-signed-in context (see below) — a
    // caller-supplied storageState has nowhere to go and would be silently dropped,
    // downgrading what the caller believes is an authed crawl to an anonymous one.
    // Fail loudly instead, matching SessionUnavailableError's "never silently downgrade"
    // rule (packages/cli/src/secrets.ts).
    if (opts.storageState) {
      throw new Error(
        "withDrivablePage: both cdpUrl and storageState were provided. storageState is " +
          "ignored when attaching to a running browser over CDP — the attached browser's " +
          "own signed-in context is used instead. Drop storageState, or unset cdpUrl / " +
          "HYPERCRAWL_BROWSER_CDP to launch a fresh browser seeded with that session.",
      );
    }
    // Attaching and a persistent profile are both "use a real profile", and this branch
    // wins. Say so: resolveCdpUrl also reads HYPERCRAWL_BROWSER_CDP, so a caller that set
    // userDataDir explicitly can have it ignored by an environment variable it never saw,
    // and would then debug a profile that was never opened.
    if (opts.userDataDir) {
      console.warn(
        `attaching to ${cdpUrl}; ignoring userDataDir ${opts.userDataDir}. ` +
          "Unset HYPERCRAWL_BROWSER_CDP (or cdpUrl) to launch the profile instead.",
      );
    }
    const attach = opts.browserFactory ?? attachBrowser;
    const browser = await attach(cdpUrl);
    const contexts = browser.contexts();
    const context = contexts[0];
    if (!context) {
      await browser.close().catch(() => {});
      throw new Error(
        `attached to ${cdpUrl} but it has no open context. Open a tab in that browser first.`,
      );
    }
    try {
      // The person's own browser: its UA, hints and userAgentData are genuine and stay
      // untouched (native identity); only the device profile is matched to its OS.
      const identity = await resolveStealthIdentity(browser, { native: true });
      await applyStealth(context as unknown as InitScriptTarget, opts.stealth, process.env, Math.random, identity);
      await applyEvalShim(context as unknown as InitScriptTarget);
      const page = await context.newPage();
      await applyResourceBlocking(page, resolveBlockedResources(opts.blockResources));
      // Page-level only (the tab we opened, never the person's other tabs): a CDP
      // Fetch session on this page. Under the route fallback it is registered last so
      // it runs first and defers allowed requests to the resource filter, and never
      // fetches navigations from this process (see EgressRouteGuardOptions).
      await installEgressRouteGuard(page, { scope: "page", allowWith: "fallback", navigationFetch: false, cdpEndpoint: cdpUrl });
      const close = async (): Promise<void> => {
        // Close only the tab we opened, then disconnect. The browser and every
        // tab the person already had stay exactly as they left them.
        await page.close().catch(() => {});
        await browser.close().catch(() => {});
      };
      return { page, close };
    } catch (err) {
      await browser.close().catch(() => {});
      throw err;
    }
  }

  // Injected-browser escape hatch: stays on the inline Playwright path so tests that pass
  // `opts.browser` and assert `browser.newContext(...)` keep working, and a reused browser
  // is never closed out from under its owner.
  if (opts.browser) {
    const browser = opts.browser;
    const proxyUrl = await resolveAdmittedProxy(opts.proxy);
    const identity = await resolveStealthIdentity(browser, stealthInputsFor(opts));
    const context = await browser.newContext(
      buildContextOptions({
        userAgent: identity.userAgent,
        storageState: opts.storageState,
        proxyUrl,
        ...(opts.identity ? { identity: opts.identity } : {}),
        ...(opts.viewport ? { viewport: opts.viewport } : {}),
      }),
    );
    try {
      // Stealth + identity + eval shim (esbuild's __name helper, so functions passed to
      // page.evaluate run in-browser) + egress guard.
      await prepareOwnedContext(context, identity, opts.stealth);
      const page = await context.newPage();
      await stealthIdentityReady(context, page);
      await applyResourceBlocking(page, resolveBlockedResources(opts.blockResources));
      observeDrivableProxy(page, proxyUrl, context as unknown as ProxyFeedbackContext, "playwright");
      const finish = await meterPage(page, proxyUrl, opts.proxy, "", "browser_page");
      // Only the context is torn down; the injected browser is the caller's to close.
      const close = closeWithMeter(() => context.close(), finish);
      return { page, close };
    } catch (err) {
      await context.close();
      throw err;
    }
  }

  // Persistent profile: launchPersistentContext returns a context that IS the
  // browser, so there is no separate Browser handle and closing the context
  // tears the whole thing down. Kept ahead of the backend path because that
  // path is built around launch()+newContext(), which by construction cannot
  // reuse a profile.
  if (opts.userDataDir) {
    const proxyUrl = await resolveAdmittedProxy(opts.proxy);
    const persistentProxy = parseProxyUrl(proxyUrl);
    // No Browser handle exists before launch, so the context-level UA (what workers and
    // popups start with) comes from the bundled Chromium's version; once launched, the
    // real version is read over CDP and pushed into every page (applyStealthIdentity).
    const launchUserAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
    const { chromium } = await loadPlaywright();
    const fullChromiumPath = opts.executablePath ? null : await safeChromiumPath();
    const context = await chromium.launchPersistentContext(opts.userDataDir, {
      headless: opts.headless ?? true,
      ...(opts.executablePath
        ? { executablePath: opts.executablePath }
        : chromiumChannel(opts.headless ?? true, { fullChromiumPath, purpose: "session" })
          ? { channel: "chromium" }
          : {}),
      args: withStealthLaunchArgs(serverBrowserArgs(process.env, opts.launch?.args ?? []), stealthEnabled(opts.stealth), launchUserAgent),
      userAgent: launchUserAgent,
      ...identityViewportOptions(opts.identity ?? defaultBrowserIdentity(), opts.viewport),
      ...(persistentProxy ? { proxy: persistentProxy } : {}),
    });
    try {
      const identity = await resolveStealthIdentity(context, stealthInputsFor(opts));
      await applyStealth(context as unknown as InitScriptTarget, opts.stealth, process.env, Math.random, identity);
      await applyStealthIdentity(context, identity);
      await applyEvalShim(context as unknown as InitScriptTarget);
      // launchPersistentContext has no storageState option, so honor the documented
      // "seed a fresh profile once via storageState" flow by injecting the cookies
      // directly; the profile persists them on disk from there.
      const seedCookies = (opts.storageState as StorageState | undefined)?.cookies;
      if (Array.isArray(seedCookies) && seedCookies.length > 0) {
        await context.addCookies(seedCookies as Parameters<typeof context.addCookies>[0]);
      }
      // A persistent context opens with one page already; reuse it rather than
      // leaving an orphan blank tab behind. Playwright gives a persistent context a
      // Browser handle, so the guard sits at the browser target (every page, popup,
      // frame and worker from its first request, sent from Chrome's own stack). Popups
      // and workers start with the launch UA (the bundled version, chosen before the
      // running one was known): the guard rewrites it to the identity's UA and hints.
      await installEgressRouteGuard(context, {
        requestHeaders: clientHintRewriter(identity, { userAgentAliases: [launchUserAgent] }),
      });
      const page = context.pages()[0] ?? (await context.newPage());
      await stealthIdentityReady(context, page);
      await applyResourceBlocking(page, resolveBlockedResources(opts.blockResources));
      observeDrivableProxy(page, proxyUrl, context as unknown as ProxyFeedbackContext, "playwright");
      const finish = await meterPage(page, proxyUrl, opts.proxy, "", "browser_page");
      return { page, close: closeWithMeter(() => context.close(), finish) };
    } catch (err) {
      await context.close();
      throw err;
    }
  }

  // No injected browser: route through the resolved backend's drivable opener. The backend
  // owns the browser it launches, so its `close()` tears down the page/context AND browser.
  const proxyUrl = await resolveAdmittedProxy(opts.proxy);
  const spec: OpenPageSpec = {
    headless: opts.headless ?? true,
    ...(opts.launch?.args ? { launchArgs: opts.launch.args } : {}),
    ...(opts.userAgent !== undefined ? { userAgent: opts.userAgent } : {}),
    // The identity supplies viewport/locale/timezone/Accept-Language; the vision loop
    // overrides the viewport to the computer tool's display size for 1:1 coordinates.
    ...(opts.identity ? { identity: opts.identity } : {}),
    ...(opts.viewport ? { viewport: opts.viewport } : {}),
    ...(proxyUrl !== undefined ? { proxyUrl } : {}),
    // DrivablePageOptions.storageState is structural (StorageState | unknown); the cast to
    // the spec's StorageState happens here at the boundary, same pattern as buildContextOptions.
    ...(opts.storageState !== undefined ? { storageState: opts.storageState as StorageState } : {}),
    ...(opts.stealth !== undefined ? { stealth: opts.stealth } : {}),
  };
  const backendId = resolveBackend(opts.backend);
  const backend = getBackend(backendId);
  const { rawPage, close } = await backend.openDrivable(spec);
  // The playwright path returns a Playwright Page; cast at the seam so DrivablePage.page
  // keeps its `Page` type for today's consumers (mcp-server/cli createPlaywrightDriver).
  const page = rawPage as Page;
  await applyResourceBlocking(page, resolveBlockedResources(opts.blockResources));
  const feedbackPage = rawPage as ProxyFeedbackPage & {
    context?: () => ProxyFeedbackContext;
    browserContext?: () => ProxyFeedbackContext;
  };
  observeDrivableProxy(feedbackPage, proxyUrl,
    backendId === "playwright" ? feedbackPage.context?.() : feedbackPage.browserContext?.(), backendId);
  const finish = await meterPage(rawPage, proxyUrl, opts.proxy, "", "browser_page");
  return { page, close: closeWithMeter(close, finish) };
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

/**
 * Playwright's locator surface, used for the rich pagination control checks (visible +
 * not-disabled). Declared minimally so the pagination factory can feature-detect it on
 * the live page (Playwright's Page has `.locator`; Puppeteer's does not).
 */
interface LocatorCapablePage {
  locator(selector: string): {
    first(): {
      count(): Promise<number>;
      isVisible(): Promise<boolean>;
      isDisabled(): Promise<boolean>;
      click(): Promise<void>;
    };
  };
}

function hasLocator(page: unknown): page is LocatorCapablePage {
  return typeof (page as { locator?: unknown }).locator === "function";
}

/**
 * Build the pagination capture callback. On a Playwright page (which exposes `.locator`)
 * it uses the rich visible/not-disabled control checks unchanged. On a backend page that
 * lacks `.locator` (Puppeteer), it falls back to the structural ActionablePage surface:
 * detect the control with a short waitForSelector, click it, and settle. Both produce one
 * HTML string per page via collectPages.
 */
function paginateCapture(
  page: EnginePage,
  paginate: PaginateOptions,
): Promise<string[]> {
  const { nextSelector, maxPages = 10, waitMs = 3000 } = paginate;
  if (hasLocator(page)) {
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
  }
  // Backend (Puppeteer) fallback over the structural ActionablePage surface: existence is
  // probed via a short waitForSelector; visible/disabled refinements aren't available
  // without locators, so a present control is treated as a usable "next".
  const hasNext = async (): Promise<boolean> =>
    page
      .waitForSelector(nextSelector, { timeout: 1500 })
      .then(() => true)
      .catch(() => false);
  const advance = async (): Promise<void> => {
    await page.click(nextSelector);
    await page.waitForTimeout(waitMs);
  };
  return collectPages(() => page.content(), hasNext, advance, maxPages);
}

/** Like fetchRenderedHtml but walks a paginator, returning one HTML string per page. */
export async function fetchRenderedPages(
  url: string,
  opts: FetchOptions & { paginate: PaginateOptions },
): Promise<string[]> {
  assertNoLinkedInStorageState(opts.storageState);
  if (isLinkedInUrl(url)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  const capture = (page: EnginePage) => paginateCapture(page, opts.paginate);
  // Injected-browser escape hatch stays on the Playwright path; otherwise route through
  // the resolved backend (default playwright -> unchanged behavior; puppeteer when asked).
  if (opts.browser) {
    return withContextPage(opts.browser, url, opts, capture);
  }
  return withBackendPage(url, opts, capture);
}
