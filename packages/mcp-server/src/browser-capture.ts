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

import {
  isLinkedInUrl,
  LINKEDIN_PROFILE_REQUIRED,
  PATH_B_BLOCK_RESOURCES,
  envProxyPoolUrls,
  nextEnvProxy,
  runWithProxyWorkload,
  withDrivablePage,
} from "@hypercrawl/core";
import { isProxyTunnelFailure } from "@hypercrawl/core";
import {
  captureJsonAfterNavigate,
  captureAllJsonAfterNavigate,
  xProvider,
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

/**
 * Images, fonts and video a social read does not need for GraphQL / embedded JSON.
 * Applied on every Path-B meter (direct, proxied, protected) so metered GB stays on
 * the data XHRs rather than media CDNs.
 */
export const HEAVY_CONTENT = [
  "*.jpg*", "*.jpeg*", "*.png*", "*.webp*", "*.gif*", "*.svg*", "*.ico*",
  "*.mp4*", "*.m3u8*", "*.webm*", "*.woff*", "*.woff2*",
  "*pbs.twimg.com*", "*video.twimg.com*", "*media.licdn.com*",
];

/** Open a native-capture page labelled for the [hypercrawl:proxy-bytes] log. */
function openNativePage(proxy: string) {
  return runWithProxyWorkload({ feature: "native_capture", reason: "native_proxy" }, () =>
    withDrivablePage({ proxy, ...PATH_B_BROWSER }));
}

/** Shared Path-B browser options: stealth puppeteer, no images/fonts/media. */
const PATH_B_BROWSER = {
  backend: "puppeteer" as const,
  headless: true,
  blockResources: [...PATH_B_BLOCK_RESOURCES],
};

interface CdpPage {
  createCDPSession?: () => Promise<{
    send: (method: string, params?: unknown) => Promise<unknown>;
    on: (event: string, listener: (e: { encodedDataLength: number }) => void) => void;
  }>;
}

/**
 * Count what a page downloads and log it when the returned function runs, so a
 * read's data use shows up per route. Logging never fails a read: a page without
 * CDP (Playwright, a test double) simply goes unmeasured.
 */
export async function meterPage(
  page: unknown,
  route: string,
  url: string,
  /** URL patterns to block; defaults to {@link HEAVY_CONTENT}. Pass `false` to meter only. */
  blockUrls: string[] | false = HEAVY_CONTENT,
): Promise<() => void> {
  const started = Date.now();
  let bytes = 0;
  try {
    const session = await (page as CdpPage).createCDPSession?.();
    if (!session) return () => {};
    await session.send("Network.enable");
    if (blockUrls) await session.send("Network.setBlockedURLs", { urls: blockUrls });
    session.on("Network.loadingFinished", (e) => { bytes += e.encodedDataLength; });
  } catch (err) {
    console.warn(`[hypercrawl] could not meter ${url}: ${err instanceof Error ? err.message : String(err)}`);
    return () => {};
  }
  return () => console.error(`[hypercrawl:read] ${JSON.stringify({ event: "page", route, url, bytes, ms: Date.now() - started })}`);
}

/**
 * Render a public page logged out with no proxy. `proxy: ""` matters: the browser
 * layer treats a missing proxy as "take the next one from the shared pool".
 */
export function buildDirectRenderHtml(deps: { open?: typeof withDrivablePage } = {}): BrowserRenderHtml {
  const open = deps.open ?? withDrivablePage;
  return async (navigateUrl) => {
    if (isLinkedInUrl(navigateUrl)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
    const { page, close } = await open({ proxy: "", ...PATH_B_BROWSER });
    const report = await meterPage(page, "direct", navigateUrl);
    try {
      const p = page as unknown as {
        goto: (u: string, o: { waitUntil: string; timeout: number }) => Promise<unknown>;
        waitForSelector: (s: string, o: { timeout: number }) => Promise<unknown>;
        content: () => Promise<string>;
      };
      await p.goto(navigateUrl, { waitUntil: "networkidle2", timeout: 30_000 }).catch(() => {});
      await p.waitForSelector("article", { timeout: 5_000 }).catch(() => {});
      return await p.content();
    } finally {
      report();
      await close();
    }
  };
}

export type BrowserCapture = (navigateUrl: string, matchUrlSubstring: string) => Promise<unknown | null>;

export function buildBrowserCapture(env: Env): BrowserCapture | undefined {
  if (!hasNativeProxy(env)) return undefined;
  return async (navigateUrl, matchUrlSubstring) => {
    // Logged out, a proxy shows X nothing the free direct route cannot.
    if (isLinkedInUrl(navigateUrl) || xProvider.matches(navigateUrl)) return null;
    const proxy = requireNativeProxy(env, navigateUrl);
    const { page, close } = await openNativePage(proxy);
    const report = await meterPage(page, "proxied", navigateUrl);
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
      report();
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
    if (isLinkedInUrl(navigateUrl) || xProvider.matches(navigateUrl)) return [];
    const proxy = requireNativeProxy(env, navigateUrl);
    const { page, close } = await openNativePage(proxy);
    const report = await meterPage(page, "proxied", navigateUrl);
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
      report();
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
    const { page, close } = await openNativePage(proxy);
    const report = await meterPage(page, "proxied", navigateUrl);
    try {
      const p = page as unknown as {
        goto: (u: string, o?: { waitUntil?: string; timeout?: number }) => Promise<unknown>;
        content: () => Promise<string>;
      };
      await p.goto(navigateUrl, { waitUntil: "domcontentloaded", timeout: 90_000 }).catch(() => {});
      const html = await p.content().catch(() => null);
      return typeof html === "string" && html.length > 0 ? html : null;
    } finally {
      report();
      await close();
    }
  };
}
