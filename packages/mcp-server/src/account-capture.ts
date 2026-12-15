/**
 * Account-aware Path-B capture. Live verification proved Instagram and X
 * login-wall an anonymous browser, so for those platforms we drive an
 * AUTHENTICATED session: pick a healthy pooled account (account-session.ts),
 * open our stealth browser seeded with its encrypted storageState and pinned to
 * its sticky residential exit, run the capture, then write the pool health
 * transition back. When no account is available (empty pool, no DB) we fall
 * through to the supplied anonymous capture so nothing regresses.
 *
 * The account SELECTION + health policy is pure and unit-tested in
 * account-session.ts; this module is the thin browser glue (smoke-only), mirrored
 * on buildBrowserCapture/…All/…RenderHtml so every native seam gets the pool.
 */

import { holdBrowserContext } from "./browser-gate.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { accountBrowserIdentity, isLinkedInUrl, LINKEDIN_PROFILE_REQUIRED, PATH_B_BLOCK_RESOURCES, runWithProxyWorkload, withDrivablePage } from "@hypercrawl/core";
import { assessBlock, isProxyTunnelFailure } from "@hypercrawl/core";
import {
  captureJsonAfterNavigate,
  captureAllJsonAfterNavigate,
  type CaptureablePage,
} from "@hypercrawl/platforms";
import {
  abandonAccountSession,
  acquireAccountSession,
  releaseAccountSession,
  type AccountSessionDeps,
  type SessionOutcome,
} from "./account-session.js";
import { leaseConfig, leaserFor, startHeartbeat } from "./account-lease.js";
import { meterPage, resolveNativeProxy, type BrowserCapture, type BrowserCaptureAll, type BrowserRenderHtml } from "./browser-capture.js";

type Env = Record<string, string | undefined>;

/** How the captures inside one traced call ran: as a pooled account, or logged out. */
const traces = new AsyncLocalStorage<{ account: number; anonymous: number }>();

/** Record how one capture ran, for the caller's traceAccountCaptures (no-op outside one). */
export function noteCapture(kind: "account" | "anonymous"): void {
  const trace = traces.getStore();
  if (trace) trace[kind]++;
}

/**
 * Run `fn` and report whether every capture it made ran as a pooled account.
 * The anonymous fallback below is silent by design, so a caller that must not
 * pass off a logged-out read as a logged-in one asks this instead of guessing.
 * A call that made no capture at all is not authenticated.
 */
export async function traceAccountCaptures<T>(fn: () => Promise<T>): Promise<{ value: T; authenticated: boolean }> {
  const trace = { account: 0, anonymous: 0 };
  const value = await traces.run(trace, fn);
  return { value, authenticated: trace.account > 0 && trace.anonymous === 0 };
}

/** Platforms whose native path requires an authenticated pooled account. */
const ACCOUNT_PLATFORMS: Record<string, string> = {
  "instagram.com": "instagram",
  "x.com": "x",
  "twitter.com": "x",
  "facebook.com": "facebook",
  "linkedin.com": "linkedin",
  // TikTok works anonymously, but it is enrollable + probe-verifiable, so honor a
  // pooled TikTok account when one exists (falls back to anonymous when none).
  "tiktok.com": "tiktok",
};

/** The account-backed platform id for a navigate URL, or null (host, www-stripped). */
export function accountPlatformForUrl(navigateUrl: string): string | null {
  let host: string;
  try {
    host = new URL(navigateUrl).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
  return ACCOUNT_PLATFORMS[host] ?? null;
}

export interface AccountCaptureOpts {
  env: Env;
  store: AccountSessionDeps;
  /**
   * The tenant whose pool to draw from. A FUNCTION so it resolves PER REQUEST —
   * the account pool must be tenant-isolated exactly like the registry reads, and
   * a plain string would freeze it to the process default at build time (letting
   * one tenant's traffic select another tenant's accounts). Wiring passes a getter
   * that reads the live request tenant.
   */
  tenantId: string | (() => string);
  /** Injectable clock for tests; defaults to Date.now in the real server. */
  now?: () => number;
}

/** Resolve the request-time tenant (a getter is read now, a string passes through). */
function tenantOf(opts: AccountCaptureOpts): string {
  return typeof opts.tenantId === "function" ? opts.tenantId() : opts.tenantId;
}

/** Proxy for a capture: the account's sticky exit, else the configured native proxy. */
function proxyFor(session: { proxyUrl?: string }, env: Env): string | undefined {
  return resolveNativeProxy(env, session.proxyUrl);
}

/** Puppeteer scroll nudge (its mouse.wheel takes an object, unlike Playwright's). */
function nudgeFor(page: unknown): () => Promise<void> {
  return async () => {
    await (page as { mouse: { wheel: (o: { deltaY: number }) => Promise<void> } }).mouse.wheel({
      deltaY: 3000,
    });
  };
}

/**
 * Spot the proxy refusing a page. That says nothing about the account: an empty
 * balance once took a working X account to "banned" through two failed reads.
 */
function proxyWatch(url: string) {
  let refused = false;
  return {
    refused: () => refused,
    onNavError: (err: unknown) => {
      refused = isProxyTunnelFailure(err);
      if (refused) console.warn(`[hypercrawl] proxy refused ${url}; account health left unchanged`);
      return refused;
    },
  };
}

/** Where each platform sends a logged-out session (the account needs a new login). */
const LOGIN_WALLS: Record<string, RegExp> = {
  instagram: /instagram\.com\/accounts\/login/,
  x: /(?:x|twitter)\.com\/(?:i\/flow\/login|login)(?:[/?#]|$)/,
  facebook: /facebook\.com\/login/,
  tiktok: /tiktok\.com\/login/,
};
/** Challenge / checkpoint pages: the platform is blocking the account, not logging it out. */
const CHALLENGE_URLS = /instagram\.com\/challenge\/|facebook\.com\/checkpoint\/|(?:x|twitter)\.com\/account\/access/;

/**
 * Why an authenticated page came back empty: a login wall ("login"), a block
 * or challenge page ("block", via core's assessBlock), or nothing recognisable
 * (null: keep the caller's soft outcome). A contentless SPA shell alone is not a block.
 */
export async function diagnoseAccountPage(page: unknown, platform: string): Promise<{ outcome: "login" | "block"; reason: string } | null> {
  const p = page as { url?: () => string; content?: () => Promise<string> };
  let url = "";
  try { url = p.url?.() ?? ""; } catch { /* closed page */ }
  if (LOGIN_WALLS[platform]?.test(url)) return { outcome: "login", reason: "login-wall" };
  if (CHALLENGE_URLS.test(url)) return { outcome: "block", reason: "challenge-url" };
  const html = await (p.content?.() ?? Promise.resolve("")).catch(() => "");
  if (!html) return null;
  const verdict = assessBlock(html);
  const signal = verdict.reasons.find((r) => !r.startsWith("shell:"));
  return verdict.blocked && signal ? { outcome: "block", reason: signal } : null;
}

/**
 * Run `op` on an authenticated account page for `navigateUrl`'s platform, writing
 * the pool transition from `classify`. The account is held under a lease for the
 * whole op (heartbeat every ttl/3) and released with the outcome. Returns the op's result, or null when no
 * account was available (caller then uses its anonymous fallback) or the op threw.
 */
async function runOnAccountPage<T>(
  opts: AccountCaptureOpts,
  navigateUrl: string,
  op: (page: unknown) => Promise<T>,
  classify: (result: T) => SessionOutcome | "skip",
): Promise<{ used: true; result: T } | { used: false }> {
  const platform = accountPlatformForUrl(navigateUrl);
  if (!platform) return { used: false };
  const now = opts.now ?? Date.now;
  const tenantId = tenantOf(opts);
  const session = await acquireAccountSession(opts.store, tenantId, platform, now(), { env: opts.env, purpose: "capture" });
  if (!session) return { used: false };
  const cfg = leaseConfig(opts.env, platform);
  const release = (outcome: SessionOutcome, reason?: string) => releaseAccountSession(
    opts.store, tenantId, session.account, outcome, now(), undefined,
    { ...(session.lease ? { lease: session.lease } : {}), cooldown: cfg.cooldown, ...(reason ? { reason } : {}) });
  let released = false;
  const stopHeartbeat = session.lease ? startHeartbeat(leaserFor(opts.store), session.lease, cfg.ttlMs, now) : () => {};

  try {
    const proxy = proxyFor(session, opts.env);
    // The signed-in browser holds one of the tenant's context slots while open.
    const releaseSlot = await holdBrowserContext("account", tenantId);
    let opened: Awaited<ReturnType<typeof withDrivablePage>>;
    try {
      opened = await runWithProxyWorkload({ feature: "account_capture", reason: "signed_in_account" }, () =>
        withDrivablePage({
          proxy,
          backend: "puppeteer",
          headless: true,
          blockResources: [...PATH_B_BLOCK_RESOURCES],
          storageState: session.storageState,
          // The account's own seeded device + geo-matched locale/timezone, the same one
          // its guided login minted the session in.
          identity: accountBrowserIdentity({ tenantId, platform, label: session.account.label, env: opts.env ?? process.env }),
        }));
    } catch (err) {
      releaseSlot();
      throw err;
    }
    const page = opened.page;
    const close = async () => { try { await opened.close(); } finally { releaseSlot(); } };
    const report = await meterPage(page, "protected", navigateUrl);
    try {
      const result = await op(page);
      let outcome: SessionOutcome | "skip" = classify(result);
      let reason: string | undefined;
      if (outcome === "soft") {
        const seen = await diagnoseAccountPage(page, platform);
        if (seen) ({ outcome, reason } = seen);
      }
      if (outcome !== "skip") { released = true; await release(outcome, reason); }
      return { used: true, result };
    } catch (err) {
      // Transient failure on this account: cool it, don't burn it. Surface to fallback.
      if (!isProxyTunnelFailure(err)) { released = true; await release("soft"); }
      throw err;
    } finally {
      report();
      await close();
    }
  } finally {
    stopHeartbeat();
    if (!released) await abandonAccountSession(opts.store, session, now());
  }
}

export interface AccountCaptures {
  browserCapture: BrowserCapture;
  browserCaptureAll: BrowserCaptureAll;
  browserRenderHtml: BrowserRenderHtml;
}

/**
 * Build all three account-aware capture seams at once, each wrapping the matching
 * anonymous fallback. Callers gate on a DB being configured (the account store
 * needs one) and pass the anonymous builders' output as the fallbacks.
 */
export function buildAccountCaptures(
  opts: AccountCaptureOpts,
  anon: {
    capture?: BrowserCapture;
    captureAll?: BrowserCaptureAll;
    renderHtml?: BrowserRenderHtml;
  },
): AccountCaptures {
  return {
    browserCapture: buildAccountBrowserCapture(opts, anon.capture),
    browserCaptureAll: buildAccountBrowserCaptureAll(opts, anon.captureAll),
    browserRenderHtml: buildAccountBrowserRenderHtml(opts, anon.renderHtml),
  };
}

/** Account-aware single-shot capture; falls back to `anonymous` when no account applies. */
export function buildAccountBrowserCapture(
  opts: AccountCaptureOpts,
  anonymous?: BrowserCapture,
): BrowserCapture {
  return async (navigateUrl, matchUrlSubstring) => {
    if (isLinkedInUrl(navigateUrl)) return null;
    let outcome: { used: true; result: unknown | null } | { used: false } = { used: false };
    const watch = proxyWatch(navigateUrl);
    try {
      outcome = await runOnAccountPage(
        opts,
        navigateUrl,
        (page) =>
          captureJsonAfterNavigate(page as CaptureablePage, navigateUrl, matchUrlSubstring, {
            tries: 24,
            intervalMs: 2000,
            nudge: nudgeFor(page),
            onNavError: watch.onNavError,
          }),
        (result) => (result ? "ok" : watch.refused() ? "skip" : "soft"),
      );
    } catch {
      outcome = { used: false };
    }
    if (outcome.used && outcome.result) { noteCapture("account"); return outcome.result; }
    noteCapture("anonymous");
    return anonymous ? anonymous(navigateUrl, matchUrlSubstring) : null;
  };
}

/** Account-aware multi-page capture; falls back to `anonymous` when no account applies. */
export function buildAccountBrowserCaptureAll(
  opts: AccountCaptureOpts,
  anonymous?: BrowserCaptureAll,
): BrowserCaptureAll {
  return async (navigateUrl, matchUrlSubstring, maxPages = 10) => {
    if (isLinkedInUrl(navigateUrl)) return [];
    let outcome: { used: true; result: unknown[] } | { used: false } = { used: false };
    const watch = proxyWatch(navigateUrl);
    try {
      outcome = await runOnAccountPage(
        opts,
        navigateUrl,
        (page) =>
          captureAllJsonAfterNavigate(page as CaptureablePage, navigateUrl, matchUrlSubstring, {
            tries: 24,
            intervalMs: 2000,
            maxPages,
            nudge: nudgeFor(page),
            onNavError: watch.onNavError,
          }),
        (result) => (result.length > 0 ? "ok" : watch.refused() ? "skip" : "soft"),
      );
    } catch {
      outcome = { used: false };
    }
    if (outcome.used && outcome.result.length > 0) { noteCapture("account"); return outcome.result; }
    noteCapture("anonymous");
    return anonymous ? anonymous(navigateUrl, matchUrlSubstring, maxPages) : [];
  };
}

/** Account-aware rendered-HTML capture; falls back to `anonymous` when no account applies. */
export function buildAccountBrowserRenderHtml(
  opts: AccountCaptureOpts,
  anonymous?: BrowserRenderHtml,
): BrowserRenderHtml {
  return async (navigateUrl) => {
    if (isLinkedInUrl(navigateUrl)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
    let outcome: { used: true; result: string | null } | { used: false } = { used: false };
    const watch = proxyWatch(navigateUrl);
    try {
      outcome = await runOnAccountPage(
        opts,
        navigateUrl,
        async (page) => {
          const p = page as {
            goto: (u: string, o?: { waitUntil?: string; timeout?: number }) => Promise<unknown>;
            content: () => Promise<string>;
          };
          await p.goto(navigateUrl, { waitUntil: "domcontentloaded", timeout: 90_000 }).catch(watch.onNavError);
          if (watch.refused()) return null;
          const html = await p.content().catch(() => null);
          return typeof html === "string" && html.length > 0 ? html : null;
        },
        (result) => (result ? "ok" : watch.refused() ? "skip" : "soft"),
      );
    } catch {
      outcome = { used: false };
    }
    if (outcome.used && outcome.result) { noteCapture("account"); return outcome.result; }
    noteCapture("anonymous");
    return anonymous ? anonymous(navigateUrl) : null;
  };
}
