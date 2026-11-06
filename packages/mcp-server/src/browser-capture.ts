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
 * Gated on a proxy being configured (`HYPERCRAWL_NATIVE_PROXY`, else
 * `HYPERCRAWL_PROXY`, then the shared pool): with none, returns undefined so a native provider falls
 * back to its bridge/signed path rather than launching a doomed datacenter browser.
 */

import { isLinkedInUrl, LINKEDIN_PROFILE_REQUIRED, envProxyPoolUrls, nextEnvProxy, withDrivablePage } from "@hypercrawl/core";
import { isProxyTunnelFailure } from "@hypercrawl/core";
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

/** Resolve one sticky exit per capture, preserving a pinned account override. */
export function resolveNativeProxy(env: Env, explicit?: string): string | undefined {
  const base = explicit?.trim() || env.HYPERCRAWL_NATIVE_PROXY?.trim() || nextEnvProxy(env);
  return base ? withSession(base) : undefined;
}

/**
 * Per-site native proxy: `HYPERCRAWL_NATIVE_PROXY_<HOST>` sends one site's captures through
 * its own exit (host with dots as underscores, `www.` dropped: `x.com` ->
 * `HYPERCRAWL_NATIVE_PROXY_X_COM`). Other sites keep `HYPERCRAWL_NATIVE_PROXY`. A set but
 * malformed value throws, so a bad deploy value fails loudly instead of falling back.
 */
export function siteNativeProxy(env: Env, navigateUrl: string): string | undefined {
  let host: string;
  try {
    host = new URL(navigateUrl).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return undefined;
  }
  const key = `HYPERCRAWL_NATIVE_PROXY_${host.replace(/[^a-z0-9]/g, "_").toUpperCase()}`;
  const value = env[key]?.trim();
  if (!value) return undefined;
  if (!/^https?:\/\/\S+$/i.test(value)) throw new Error(`${key} must be an http(s) proxy URL`);
  return value;
}

function requireNativeProxy(env: Env, navigateUrl: string): string {
  const proxy = resolveNativeProxy(env, siteNativeProxy(env, navigateUrl));
  if (!proxy) throw new Error("Native capture proxy is no longer configured");
  return proxy;
}

/** Check configuration without consuming the pool cursor or its health state. */
function hasNativeProxy(env: Env): boolean {
  const siteOverride = Object.keys(env).some((k) => k.startsWith("HYPERCRAWL_NATIVE_PROXY_") && env[k]?.trim());
  return Boolean(
    siteOverride || env.HYPERCRAWL_NATIVE_PROXY?.trim() || env.HYPERCRAWL_PROXY?.trim() || envProxyPoolUrls(env).length,
  );
}

export type BrowserCapture = (navigateUrl: string, matchUrlSubstring: string) => Promise<unknown | null>;

export function buildBrowserCapture(env: Env): BrowserCapture | undefined {
  if (!hasNativeProxy(env)) return undefined;
  return async (navigateUrl, matchUrlSubstring) => {
    if (isLinkedInUrl(navigateUrl)) return null;
    const proxy = requireNativeProxy(env, navigateUrl);
    const { page, close } = await withDrivablePage({ proxy, backend: "puppeteer", headless: true });
    try {
      return await captureJsonAfterNavigate(
        page as unknown as CaptureablePage,
        navigateUrl,
        matchUrlSubstring,
        {
          tries: 24,
          intervalMs: 2000,
          onNavError: isProxyTunnelFailure,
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
  if (!hasNativeProxy(env)) return undefined;
  return async (navigateUrl, matchUrlSubstring, maxPages = 10) => {
    if (isLinkedInUrl(navigateUrl)) return [];
    const proxy = requireNativeProxy(env, navigateUrl);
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
          onNavError: isProxyTunnelFailure,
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
  if (!hasNativeProxy(env)) return undefined;
  return async (navigateUrl) => {
    if (isLinkedInUrl(navigateUrl)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
    const proxy = requireNativeProxy(env, navigateUrl);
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
