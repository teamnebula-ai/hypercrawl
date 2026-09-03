/**
 * PlatformContext.browserCapture wiring for native Path-B providers (TikTok now;
 * Instagram/X/Facebook as they land). Opens HyperCrawl's OWN puppeteer-extra-
 * stealth browser through a sticky residential/mobile proxy, drives the page
 * (scrolling to trigger the lazy data XHR), captures the first non-empty JSON
 * whose URL matches, and tears the page down.
 *
 * Two requirements proven against TikTok LIVE, encoded here so every native
 * provider inherits them:
 *  - `backend:"puppeteer"` (extra-stealth). Plain Playwright is detected and the
 *    platform answers the data XHR with an EMPTY 200 body; puppeteer-stealth
 *    returns the full payload.
 *  - a STICKY residential IP per capture. When the proxy URL carries a
 *    `{session}` placeholder we mint a fresh session id per capture, so captures
 *    spread across IPs while each page load stays on ONE IP (a plain rotating
 *    endpoint hops IPs per connection, which the platform rejects).
 *
 * Gated on a proxy being configured. Resolution order is
 * `HYPERCRAWL_NATIVE_PROXY` (explicit native override), then `HYPERCRAWL_PROXY`
 * (single), then the shared rotation pool `HYPERCRAWL_PROXIES` /
 * `HYPERCRAWL_PROXY_TEMPLATE`. With none, returns undefined so a native provider
 * falls back to its bridge/signed path rather than launching a doomed datacenter
 * browser.
 *
 * The pool fallback exists because the split cost a production outage. A host
 * configured the documented way, with only `HYPERCRAWL_PROXIES`, built all three
 * seams as `undefined`. The account-aware wrappers still presented as functions,
 * so nothing looked unwired; they just answered empty in a few milliseconds,
 * without ever launching a browser, and `/v1/instagram/discover` reported
 * "instagram profile unavailable" as though Instagram had refused us. Two
 * deployments then drifted into opposite halves of the same config: one had the
 * pool and no native proxy, the other a native proxy and no pool.
 */

import { withDrivablePage, nextEnvProxy } from "@hypercrawl/core";
import {
  captureJsonAfterNavigate,
  captureAllJsonAfterNavigate,
  type CaptureablePage,
} from "@hypercrawl/platforms";

type Env = Record<string, string | undefined>;

/** Substitute a fresh sticky-session id into a `{session}` proxy template. */
export function withSession(proxy: string, rng: () => number = Math.random): string {
  if (!proxy.includes("{session}")) return proxy;
  const id = rng().toString(36).slice(2, 10) || "s0";
  return proxy.split("{session}").join(id);
}

/**
 * The proxy this capture should use, or undefined when none is configured.
 *
 * Resolved per capture, not once at build time: the rotation pool hands out a
 * different member each call, which is exactly the stickiness these seams want
 * (one IP for the whole page load, successive captures spread across IPs).
 */
export function resolveNativeProxy(env: Env): string | undefined {
  const explicit = env.HYPERCRAWL_NATIVE_PROXY ?? env.HYPERCRAWL_PROXY;
  if (explicit) return explicit;
  return nextEnvProxy(env as NodeJS.ProcessEnv);
}

/** True when any proxy source is configured, so the seams are worth building. */
export function nativeProxyConfigured(env: Env): boolean {
  return resolveNativeProxy(env) !== undefined;
}

let warnedNoProxy = false;

/**
 * Say so, once, when native capture is disabled. Silence here reads as "the
 * platform blocked us" downstream, which sends the next person hunting proxies
 * and anti-bot behaviour instead of an unset variable.
 */
function warnNativeCaptureDisabled(): void {
  if (warnedNoProxy) return;
  warnedNoProxy = true;
  console.error(
    "native browser capture disabled: no proxy configured. Set " +
      "HYPERCRAWL_NATIVE_PROXY, HYPERCRAWL_PROXY, or HYPERCRAWL_PROXIES. " +
      "Platform providers that need their own browser (Instagram, TikTok, X, " +
      "Facebook) will report their target as unavailable until one is set.",
  );
}

export type BrowserCapture = (navigateUrl: string, matchUrlSubstring: string) => Promise<unknown | null>;

export function buildBrowserCapture(env: Env): BrowserCapture | undefined {
  if (!nativeProxyConfigured(env)) {
    warnNativeCaptureDisabled();
    return undefined;
  }
  return async (navigateUrl, matchUrlSubstring) => {
    const base = resolveNativeProxy(env);
    const proxy = base ? withSession(base) : undefined;
    const { page, close } = await withDrivablePage({ proxy, backend: "puppeteer", headless: true });
    try {
      return await captureJsonAfterNavigate(
        page as unknown as CaptureablePage,
        navigateUrl,
        matchUrlSubstring,
        {
          tries: 24,
          intervalMs: 2000,
          // Puppeteer's mouse.wheel takes an object (unlike Playwright's).
          nudge: async () => {
            await (
              page as unknown as { mouse: { wheel: (o: { deltaY: number }) => Promise<void> } }
            ).mouse.wheel({ deltaY: 3000 });
          },
        },
      );
    } finally {
      await close();
    }
  };
}

export type BrowserCaptureAll = (
  navigateUrl: string,
  matchUrlSubstring: string,
  maxPages?: number,
) => Promise<unknown[]>;

/**
 * PlatformContext.browserCaptureAll wiring — the multi-page variant of
 * buildBrowserCapture. Keeps scrolling and returns every matching XHR body (up to
 * `maxPages`, default 10) so providers can paginate. Same stealth browser, sticky
 * residential IP, and proxy gating; undefined when no proxy is configured.
 */
export function buildBrowserCaptureAll(env: Env): BrowserCaptureAll | undefined {
  if (!nativeProxyConfigured(env)) {
    warnNativeCaptureDisabled();
    return undefined;
  }
  return async (navigateUrl, matchUrlSubstring, maxPages = 10) => {
    const base = resolveNativeProxy(env);
    const proxy = base ? withSession(base) : undefined;
    const { page, close } = await withDrivablePage({ proxy, backend: "puppeteer", headless: true });
    try {
      return await captureAllJsonAfterNavigate(
        page as unknown as CaptureablePage,
        navigateUrl,
        matchUrlSubstring,
        {
          tries: 24,
          intervalMs: 2000,
          maxPages,
          nudge: async () => {
            await (
              page as unknown as { mouse: { wheel: (o: { deltaY: number }) => Promise<void> } }
            ).mouse.wheel({ deltaY: 3000 });
          },
        },
      );
    } finally {
      await close();
    }
  };
}

export type BrowserRenderHtml = (navigateUrl: string) => Promise<string | null>;

/**
 * PlatformContext.browserRenderHtml wiring — the HTML variant of the capture
 * above, for providers (Instagram) that EMBED their data as JSON in the rendered
 * document rather than only fetching it over XHR. Opens the same stealth browser
 * through a sticky residential IP, navigates, and returns `page.content()` — the
 * fully-rendered HTML, whose `<script type="application/json">` blob the provider
 * parses. Same proxy gating as buildBrowserCapture; undefined when no proxy is set.
 */
export function buildBrowserRenderHtml(env: Env): BrowserRenderHtml | undefined {
  if (!nativeProxyConfigured(env)) {
    warnNativeCaptureDisabled();
    return undefined;
  }
  return async (navigateUrl) => {
    const base = resolveNativeProxy(env);
    const proxy = base ? withSession(base) : undefined;
    const { page, close } = await withDrivablePage({ proxy, backend: "puppeteer", headless: true });
    try {
      const p = page as unknown as {
        goto: (u: string, o?: { waitUntil?: string; timeout?: number }) => Promise<unknown>;
        content: () => Promise<string>;
      };
      await p.goto(navigateUrl, { waitUntil: "domcontentloaded", timeout: 90_000 }).catch(() => {});
      const html = await p.content().catch(() => null);
      return typeof html === "string" && html.length > 0 ? html : null;
    } finally {
      await close();
    }
  };
}
