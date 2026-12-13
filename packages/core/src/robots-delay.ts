/**
 * robots.txt `Crawl-delay`, looked up once per origin and cached.
 *
 * HyperCrawl paces each host at the longer of its own delay and the delay the site
 * asks for. This module answers the second half. It fetches `/robots.txt` with a
 * plain HTTP GET (no browser, no escalation ladder, no pacing of its own), reads the
 * `Crawl-delay` for the `hypercrawl` user agent through `robotsCrawlDelaySeconds`,
 * and caches the answer per origin for `ttlMs`.
 *
 * The GET leaves through the same default exit as a page fetch: the configured
 * `HYPERCRAWL_PROXY` or the next `HYPERCRAWL_PROXIES` pool member. It goes direct only
 * when no proxy is configured, so a proxied deployment never shows its own IP to a
 * site to read robots.txt.
 *
 * A robots.txt that is missing, unreachable, not a 2xx, or unparseable yields no
 * site delay. That answer is cached too, so a dead robots.txt costs one request per
 * TTL rather than one per page.
 */

import { assertAllowedUrl, egressFetch } from "./egress.js";
import { robotsCrawlDelaySeconds } from "./robots.js";
import { admitMeteredProxy } from "./metered-proxy-admission.js";
import { logProxyBodyUsage, runWithProxyWorkload } from "./proxy-usage.js";
import { envProxyPoolUrls, parseProxyUrl, resolveProxyUrl } from "./proxy.js";

/** Token matched against robots.txt `User-agent` groups. Same token as `parseRobots` callers use. */
export const ROBOTS_USER_AGENT = "hypercrawl";

/** How long a robots.txt answer is reused for one origin. */
export const ROBOTS_DELAY_TTL_MS = 60 * 60_000;

/** The longest `Crawl-delay` honored. A larger value is paced at this ceiling and logged. */
export const MAX_ROBOTS_CRAWL_DELAY_MS = 60_000;

/** Give up on a robots.txt request after this long and treat the site as setting no delay. */
export const ROBOTS_FETCH_TIMEOUT_MS = 5_000;

/** robots.txt bodies past this size are truncated before parsing (RFC 9309 sets 500 KiB). */
const MAX_ROBOTS_BYTES = 500 * 1024;

/** Fetch a robots.txt URL. Resolve null when there is no usable document. */
export type RobotsTextFetch = (url: string) => Promise<string | null>;

export interface RobotsDelayCacheOptions {
  fetchText?: RobotsTextFetch;
  ttlMs?: number;
  maxDelayMs?: number;
  userAgent?: string;
  now?: () => number;
  log?: (message: string) => void;
}

interface CachedDelay {
  delayMs: number;
  expiresAt: number;
}

/** Redirect hops followed for robots.txt (RFC 9309 asks for at least five). */
const MAX_ROBOTS_REDIRECTS = 5;

/**
 * Plain GET with no proxy, held to the egress policy on every hop (pinned DNS,
 * re-checked redirects). Resolves null for a non-2xx response.
 */
async function directGet(url: string): Promise<string | null> {
  const res = await egressFetch(url, {
    redirect: "follow",
    egress: { maxRedirects: MAX_ROBOTS_REDIRECTS },
    signal: AbortSignal.timeout(ROBOTS_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  return (await res.text()).slice(0, MAX_ROBOTS_BYTES);
}

/**
 * Plain GET through `proxyUrl`, using Playwright's HTTP client (no browser).
 * Redirects are followed by hand so each hop's URL is checked against the egress
 * policy before it is requested. (The proxy resolves the name, so the address
 * cannot be pinned here; the check still refuses private literals, loopback names
 * and names that resolve privately from this host.)
 */
async function proxiedGet(url: string, proxyUrl: string): Promise<string | null> {
  const proxy = parseProxyUrl(proxyUrl);
  if (!proxy) return null;
  const { request } = await import("playwright");
  const ctx = await request.newContext({ proxy, timeout: ROBOTS_FETCH_TIMEOUT_MS });
  try {
    let current = url;
    for (let hop = 0; ; hop++) {
      await assertAllowedUrl(current);
      const res = await ctx.get(current, { maxRedirects: 0 });
      const location = res.headers()["location"];
      if (res.status() >= 300 && res.status() < 400 && location) {
        await res.dispose();
        if (hop >= MAX_ROBOTS_REDIRECTS) return null;
        current = new URL(location, current).href;
        continue;
      }
      if (!res.ok()) return null;
      return (await res.text()).slice(0, MAX_ROBOTS_BYTES);
    }
  } finally {
    await ctx.dispose();
  }
}

export interface RobotsFetchSeams {
  direct?: (url: string) => Promise<string | null>;
  viaProxy?: (url: string, proxyUrl: string) => Promise<string | null>;
  resolveProxy?: (env: NodeJS.ProcessEnv) => string | undefined;
}

/**
 * The default robots.txt fetch for a deployment. With `HYPERCRAWL_PROXY` or a proxy
 * pool configured, the GET goes through the exit a page fetch would use. When a pool
 * is configured but has no usable exit, it resolves null (no site delay) rather than
 * going direct. With no proxy configured it is a direct GET.
 */
export function robotsTextFetchFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  seams: RobotsFetchSeams = {},
): RobotsTextFetch {
  const direct = seams.direct ?? directGet;
  const viaProxy = seams.viaProxy ?? proxiedGet;
  const resolveProxy = seams.resolveProxy ?? ((e: NodeJS.ProcessEnv) => resolveProxyUrl(undefined, e));
  const proxyConfigured = Boolean(env.HYPERCRAWL_PROXY?.trim()) || envProxyPoolUrls(env).length > 0;
  return async (url) => {
    if (!proxyConfigured) return direct(url);
    let proxyUrl: string | undefined;
    try {
      proxyUrl = resolveProxy(env);
      await admitMeteredProxy(proxyUrl, env);
    } catch {
      return null; // no exit currently accepts new requests
    }
    if (!proxyUrl) return null;
    const record = (body: string | null) =>
      runWithProxyWorkload({ feature: "robots", route: "pool" }, () => logProxyBodyUsage({ proxyUrl, url, body, env }));
    let body: string | null;
    try {
      body = await viaProxy(url, proxyUrl);
    } catch (err) {
      record(null); // a failed attempt still went through the metered proxy: count the request
      throw err;
    }
    record(body);
    return body;
  };
}

function originOf(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export class RobotsDelayCache {
  private readonly fetchText: RobotsTextFetch;
  private readonly ttlMs: number;
  private readonly maxDelayMs: number;
  private readonly userAgent: string;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly cache = new Map<string, CachedDelay>();
  /** One in-flight lookup per origin, so a concurrent crawl wave fetches robots.txt once. */
  private readonly pending = new Map<string, Promise<number>>();

  constructor(opts: RobotsDelayCacheOptions = {}) {
    this.fetchText = opts.fetchText ?? robotsTextFetchFromEnv();
    this.ttlMs = opts.ttlMs ?? ROBOTS_DELAY_TTL_MS;
    this.maxDelayMs = opts.maxDelayMs ?? MAX_ROBOTS_CRAWL_DELAY_MS;
    this.userAgent = opts.userAgent ?? ROBOTS_USER_AGENT;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((message) => console.warn(message));
  }

  /** The site's requested delay for `url`'s origin, in ms. 0 when it asks for none. */
  async delayMs(url: string): Promise<number> {
    const origin = originOf(url);
    if (!origin) return 0;
    const t = this.now();
    const cached = this.cache.get(origin);
    if (cached && cached.expiresAt > t) return cached.delayMs;
    for (const [key, entry] of this.cache) {
      if (entry.expiresAt <= t) this.cache.delete(key);
    }
    const inFlight = this.pending.get(origin);
    if (inFlight) return inFlight;
    const lookup = this.lookup(origin).finally(() => this.pending.delete(origin));
    this.pending.set(origin, lookup);
    return lookup;
  }

  private async lookup(origin: string): Promise<number> {
    let delayMs = 0;
    try {
      const txt = await this.fetchText(`${origin}/robots.txt`);
      const seconds = txt === null ? undefined : robotsCrawlDelaySeconds(txt, this.userAgent);
      if (seconds !== undefined) {
        delayMs = Math.round(seconds * 1000);
        if (delayMs > this.maxDelayMs) {
          this.log(
            `[hypercrawl] robots.txt for ${origin} asks for Crawl-delay ${seconds}s; ` +
              `pacing at the ${this.maxDelayMs / 1000}s cap instead`,
          );
          delayMs = this.maxDelayMs;
        }
      }
    } catch {
      delayMs = 0; // unreachable robots.txt: no site delay
    }
    this.cache.set(origin, { delayMs, expiresAt: this.now() + this.ttlMs });
    return delayMs;
  }
}
