import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { isIpRoyalProxy, mayRouteAroundIpRoyal } from "./iproyal-hosts.js";

export interface ProxyPoolOptions {
  failureThreshold?: number;
  resetMs?: number;
  now?: () => number;
}

interface State {
  failures: number;
  trippedAt: number | null;
  // True while a previously-tripped proxy is serving its first post-cooldown
  // request: it is on probation, so a single failure re-trips it immediately
  // (half-open) instead of granting it the full failure budget again.
  halfOpen: boolean;
}

export class ProxyPool {
  private state = new Map<string, State>();
  private idx = 0;
  private readonly threshold: number;
  private readonly resetMs: number;
  private readonly now: () => number;

  constructor(private urls: string[], opts: ProxyPoolOptions = {}) {
    // Env exposes the breaker thresholds for operators (Ghost has the same knobs);
    // an explicit option still wins, so every caller that passes options is unaffected.
    this.threshold =
      opts.failureThreshold ?? Number(process.env.HYPERCRAWL_CB_FAILURE_THRESHOLD ?? 3);
    this.resetMs = opts.resetMs ?? Number(process.env.HYPERCRAWL_CB_RESET_MS ?? 60_000);
    this.now = opts.now ?? Date.now;
    for (const u of urls) this.state.set(u, { failures: 0, trippedAt: null, halfOpen: false });
  }

  next(): string | undefined {
    const n = this.urls.length;
    if (n === 0) return undefined;
    for (let i = 0; i < n; i++) {
      const url = this.urls[(this.idx + i) % n]!;
      const s = this.state.get(url)!;
      if (s.trippedAt !== null && this.now() - s.trippedAt < this.resetMs) continue;
      // Cooldown elapsed: hand the proxy out again, but as a half-open probe —
      // it stays on probation (markFailure re-trips it on the FIRST failure)
      // until a markSuccess closes the breaker. A naive reset here would give a
      // chronically-dead proxy the full failure budget again every cooldown.
      if (s.trippedAt !== null) { s.trippedAt = null; s.failures = 0; s.halfOpen = true; }
      this.idx = (this.idx + i + 1) % n;
      return url;
    }
    return undefined;
  }

  markFailure(url: string): void {
    const s = this.state.get(url);
    if (!s) return;
    // Half-open probe failed: re-trip immediately rather than restarting the
    // whole threshold countdown for a proxy we already know is bad.
    if (s.halfOpen) {
      s.halfOpen = false;
      s.failures = this.threshold;
      s.trippedAt = this.now();
      return;
    }
    s.failures += 1;
    if (s.failures >= this.threshold && s.trippedAt === null) s.trippedAt = this.now();
  }

  markSuccess(url: string): void {
    const s = this.state.get(url);
    if (!s) return;
    s.failures = 0;
    s.trippedAt = null;
    s.halfOpen = false;
  }
}

/**
 * Playwright's per-context proxy shape. `server` carries scheme+host+port only;
 * credentials are separate (Playwright rejects creds embedded in `server`).
 */
export interface PlaywrightProxy {
  server: string;
  username?: string;
  password?: string;
  /** Chromium proxy-bypass list: hosts routed direct (see {@link DEFAULT_PROXY_BYPASS}). */
  bypass?: string;
}

/**
 * Pin a residential gateway session using its provider's credential syntax.
 *
 * Residential pools rotate the exit per request, which is what you want for
 * spreading a crawl and actively harmful for anything stateful. A login is the
 * clear case: the password POST and the 2FA callback leave from two different
 * cities, the site reads that as credential stuffing, and the attempt is
 * rejected outright. Observed exactly that on LinkedIn — one attempt reached a
 * normal 2FA prompt, the next was refused at the login form, with nothing
 * changed but the exit IP. Pinning fixed it.
 *
 * IPRoyal's geo gateway uses password parameters and an eight-character ID.
 * Dedicated IP endpoints retain their supplied credentials; a session suffix
 * would break authentication. Other gateways retain the legacy Apify-style
 * username suffix. Explicit sessions are preserved.
 */
export function withProxySession(
  proxy: PlaywrightProxy | undefined,
  sessionId: string | undefined,
): PlaywrightProxy | undefined {
  if (!proxy || !sessionId) return proxy;
  const username = proxy.username;
  // Nothing to attach a parameter to. Providers that authenticate by IP
  // allowlist have no username, and inventing one would break the auth.
  if (!username) return proxy;
  let host = "";
  try { host = new URL(proxy.server).hostname.replace(/^\[|\]$/g, ""); } catch { /* legacy server shape */ }
  if (isIP(host)) return proxy;
  if (host === "geo.iproyal.com") {
    const password = proxy.password;
    if (!password || /_session-/.test(password)) return proxy;
    const id = /^[A-Za-z0-9]{8}$/.test(sessionId)
      ? sessionId
      : createHash("sha256").update(sessionId).digest("hex").slice(0, 8);
    const lifetime = /_lifetime-/.test(password) ? "" : "_lifetime-10m";
    return { ...proxy, password: `${password}_session-${id}${lifetime}` };
  }
  if (/(^|,)session-/.test(username)) return proxy;
  // Keep the id to characters every provider accepts.
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  if (!safe) return proxy;
  return { ...proxy, username: `${username},session-${safe}` };
}

/**
 * Hosts routed DIRECT, never through the configured proxy.
 *
 * Not a preference — a hard requirement imposed by the proxy vendor. Every lease in
 * the IPRoyal pool answers `CONNECT <host>.gov:443` with `HTTP/1.1 403 Forbidden`
 * (verified on all four exits, 2026-09-14), which Chromium surfaces as the opaque
 * `net::ERR_TUNNEL_CONNECTION_FAILED`. It is vendor policy, not a dead exit, so
 * rotating to another proxy cannot help: every member fails identically, the
 * circuit-breaker trips the whole pool, and a caller researching federal contract
 * data gets nothing.
 *
 * The VM's own egress reaches these hosts perfectly well (www.sbir.gov 200,
 * api.usaspending.gov 200), so the fix is to not proxy them at all. `.gov` and `.mil`
 * are public-record sources with no bot-defence reason to hide our origin IP behind a
 * residential exit, which is why bypassing them costs nothing.
 *
 * Syntax is Chromium's proxy-bypass list, which Playwright passes through verbatim:
 * a leading dot is a domain-suffix match, so `.gov` covers `sbir.gov` and
 * `api.www.sbir.gov` alike. Override with HYPERCRAWL_PROXY_BYPASS (empty string
 * disables bypassing entirely).
 */
export const DEFAULT_PROXY_BYPASS = ".gov,.mil";

/** The configured bypass list, defaulting to {@link DEFAULT_PROXY_BYPASS}. */
export function proxyBypassList(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.HYPERCRAWL_PROXY_BYPASS;
  return raw === undefined ? DEFAULT_PROXY_BYPASS : raw;
}

/**
 * Does `host` match one entry of a Chromium-style bypass list?
 *
 * Implements the subset of Chromium's syntax we actually emit: a leading-dot or
 * `*.`-prefixed entry is a domain-suffix match (`.gov` matches `sbir.gov` AND
 * `api.www.sbir.gov`), anything else is an exact hostname match. Case-insensitive.
 * Exists so the non-browser paths (plain HTTP fetch, the unblocker rung) honour the
 * same list Chromium enforces for the browser paths — one rule, two enforcers.
 */
export function hostMatchesBypass(host: string, list: string): boolean {
  const h = host.trim().toLowerCase();
  if (!h) return false;
  return list
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
    .some((entry) => {
      const suffix = entry.startsWith("*.") ? entry.slice(1) : entry;
      if (suffix.startsWith(".")) return h === suffix.slice(1) || h.endsWith(suffix);
      return h === suffix;
    });
}

/**
 * Should this URL skip the proxy entirely? True when its host matches the configured
 * bypass list. Unparseable input is never bypassed (fail closed onto the proxy).
 */
export function shouldBypassProxy(url: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const list = proxyBypassList(env);
  if (!list.trim()) return false;
  try {
    return hostMatchesBypass(new URL(url).hostname, list);
  } catch {
    return false;
  }
}

/**
 * Parse a proxy URL (`http`/`https`/`socks5`, optional `user:pass@`) into Playwright's
 * proxy shape. Residential-proxy credentials frequently contain reserved characters,
 * so userinfo is URL-decoded. Returns undefined for empty/unparseable input.
 *
 * `sessionId` (or HYPERCRAWL_PROXY_SESSION) pins the exit IP — see
 * {@link withProxySession} for why that matters.
 */
export function parseProxyUrl(
  url: string | undefined,
  sessionId?: string,
  env: NodeJS.ProcessEnv = process.env,
): PlaywrightProxy | undefined {
  if (!url) return undefined;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (!u.host) return undefined;
  const proxy: PlaywrightProxy = { server: `${u.protocol}//${u.host}` };
  if (u.username) proxy.username = decodeURIComponent(u.username);
  if (u.password) proxy.password = decodeURIComponent(u.password);
  // Attach the bypass list so Chromium routes .gov/.mil DIRECT instead of asking the
  // proxy to CONNECT to a host it answers 403 for. Done here, at the single place a
  // proxy URL becomes a browser proxy, so every capture path (fetch, paginated fetch,
  // the drivable agent page) inherits it — including the drivable path, which opens a
  // browser before it knows which URL it will visit and so could not be fixed by a
  // per-URL check. Omitted when the list is empty, to keep the object shape unchanged
  // for callers that disable bypassing.
  const bypass = proxyBypassList(env);
  if (bypass.trim()) proxy.bypass = bypass;
  return withProxySession(proxy, sessionId ?? env.HYPERCRAWL_PROXY_SESSION);
}

// Module-level rotation pool for HYPERCRAWL_PROXIES, rebuilt when the list changes so
// round-robin state persists across fetches in a process.
let envPool: ProxyPool | undefined;
let envPoolKey = "";

/** Test seam: reset the cached env rotation pool. */
export function __resetEnvProxyPool(): void {
  envPool = undefined;
  envPoolKey = "";
}

/** Placeholder replaced with the 1-based session number in a proxy template. */
const SESSION_TOKEN = "{session}";

/**
 * Expand a session-templated proxy URL into a fixed rotation pool.
 *
 * Residential vendors hand out distinct exit IPs by varying a *session id* inside the
 * proxy username (Webshare `user-US-7`, Bright Data `user-session-7`, Apify
 * `groups-RESIDENTIAL,session-7`), so one credential yields N sticky exits. Rather than
 * teach the pool about any vendor, callers supply a template containing `{session}` and
 * a size; each slot becomes an ordinary pool member that {@link ProxyPool} rotates and
 * circuit-breaks like any other.
 *
 * Returns [] when the template is empty, has no `{session}` placeholder, or size < 1 —
 * a malformed template must not silently collapse into N identical exits, which would
 * look like a pool while sharing one IP and burning it as a unit.
 */
export function expandProxyTemplate(template: string | undefined, size: number): string[] {
  const t = template?.trim();
  if (!t || !t.includes(SESSION_TOKEN)) return [];
  const n = Math.floor(size);
  if (!Number.isFinite(n) || n < 1) return [];
  return Array.from({ length: n }, (_, i) => t.split(SESSION_TOKEN).join(String(i + 1)));
}

/**
 * Resolve the configured rotation pool members from the environment, in precedence
 * order: an explicit comma-separated `HYPERCRAWL_PROXIES` list wins, else a
 * `HYPERCRAWL_PROXY_TEMPLATE` + `HYPERCRAWL_PROXY_POOL_SIZE` (default 10) expansion.
 * Returns [] when neither is configured.
 */
export function envProxyPoolUrls(env: NodeJS.ProcessEnv = process.env): string[] {
  const list = env.HYPERCRAWL_PROXIES?.trim();
  if (list) {
    return list
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return expandProxyTemplate(
    env.HYPERCRAWL_PROXY_TEMPLATE,
    Number(env.HYPERCRAWL_PROXY_POOL_SIZE ?? 10),
  );
}

/**
 * Pick the next proxy URL from the environment: a single `HYPERCRAWL_PROXY`, or the
 * next entry of the rotation pool (a comma-separated `HYPERCRAWL_PROXIES` list, or a
 * `HYPERCRAWL_PROXY_TEMPLATE` expansion) — round-robin with the same circuit-breaking
 * as {@link ProxyPool}. Returns undefined when none is set. Throws when all
 * configured exits are cooling down, so callers cannot silently go direct.
 */
export function nextEnvProxy(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const single = env.HYPERCRAWL_PROXY?.trim();
  if (single) return single;
  const members = envProxyPoolUrls(env);
  if (members.length === 0) return undefined;
  // Key the cached pool on the resolved members so a template change (or a switch
  // between list and template config) rebuilds it, while a stable config keeps its
  // round-robin cursor and breaker state across fetches.
  const list = members.join(",");
  if (envPoolKey !== list) {
    envPool = new ProxyPool(members);
    envPoolKey = list;
  }
  const next = envPool?.next();
  if (!next) throw new Error("No healthy proxy available; configured proxy pool is cooling down");
  return next;
}

/**
 * Report the outcome of a fetch made through `url` back to the env rotation pool's
 * circuit-breaker — the same pool {@link nextEnvProxy} rotates over for HYPERCRAWL_PROXIES.
 * A failure (timeout, connection error, 403/challenge stub) increments the breaker and
 * trips the proxy once it crosses the threshold so later rotations skip it; a success
 * clears its accumulated failure count. No-op when there is no rotation pool (a single
 * HYPERCRAWL_PROXY, an explicit proxy, or none configured) or when `url` is not a pool
 * member — closing the missing feedback that previously let bad residential exits keep
 * being handed out.
 */
export function reportEnvProxyResult(url: string | undefined, ok: boolean): void {
  if (!url || !envPool) return;
  if (ok) envPool.markSuccess(url);
  else envPool.markFailure(url);
}

/**
 * Markers of a proxy refusing to open a tunnel at all, as opposed to a site blocking us.
 *
 * Chromium collapses every CONNECT failure into `net::ERR_TUNNEL_CONNECTION_FAILED`,
 * and curl into `CONNECT tunnel failed, response 403`. Both mean the request never
 * reached the origin: the PROXY declined it. That distinction is what makes this worth
 * detecting separately — a site block is worth escalating against (a stealthier
 * browser, an agent, a specialist), while a refused tunnel is refused identically for
 * every rung, so climbing the ladder just spends the budget to collect the same error
 * five more times. That is precisely what burned a whole acquire slot budget on
 * sbir.gov on 2026-09-14.
 */
const TUNNEL_FAILURE_MARKERS = [
  "err_tunnel_connection_failed",
  "connect tunnel failed",
  "err_proxy_connection_failed",
  "err_no_supported_proxies",
  "proxy connection failed",
];

/**
 * Is this error the proxy refusing to tunnel, rather than the origin blocking us?
 *
 * Callers use it to fail LOUDLY and immediately instead of escalating: no rung can
 * reach a host the transport itself declines, so the honest outcome is a named block
 * ("the proxy refused this host") delivered in seconds, not a silent budget burn
 * ending in a generic timeout.
 */
export function isProxyTunnelFailure(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err ?? "")).toLowerCase();
  if (!msg) return false;
  return TUNNEL_FAILURE_MARKERS.some((m) => msg.includes(m));
}

/**
 * What a refused tunnel means for the rest of an acquire ladder on `url`:
 *
 *  - `bypass_listed` — the host is on the bypass list, so the vendor is known to refuse it
 *    on every exit. A rung that still tunnelled it ignored the list; no rotation can help.
 *  - `single_exit`   — at most one exit is configured (a single `HYPERCRAWL_PROXY`, a pool
 *    of one, or none from the env, meaning an explicit per-call proxy). Every later rung
 *    draws the same exit and hits the same refusal.
 *  - `rotatable`     — a pool of two or more exits. Each rung resolves its own proxy and
 *    round-robins the pool, so one dead or blacklisted exit is exactly the failure the
 *    next rung's draw (and the circuit breaker) can route around.
 *
 * Only the first two are worth stopping the ladder for.
 */
export type TunnelFailureScope = "bypass_listed" | "single_exit" | "rotatable";

export function classifyTunnelFailure(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): TunnelFailureScope {
  if (shouldBypassProxy(url, env)) return "bypass_listed";
  // A single HYPERCRAWL_PROXY wins over any pool in nextEnvProxy, so no rotation happens.
  const single = env.HYPERCRAWL_PROXY?.trim();
  if (single) {
    // One dead IPRoyal exit still leaves direct + managed unblocker for ordinary
    // hosts. Instagram / X / Reddit / LinkedIn must keep failing loudly.
    if (isIpRoyalProxy(single, env) && mayRouteAroundIpRoyal({ url })) return "rotatable";
    return "single_exit";
  }
  const pool = envProxyPoolUrls(env);
  if (pool.length > 1) return "rotatable";
  if (pool.length === 1 && isIpRoyalProxy(pool[0], env) && mayRouteAroundIpRoyal({ url })) {
    return "rotatable";
  }
  return "single_exit";
}

/**
 * Is the default egress (what a call without an explicit proxy uses) IPRoyal?
 * A single HYPERCRAWL_PROXY wins over any pool, matching {@link nextEnvProxy}.
 */
export function configuredEgressIsIpRoyal(env: NodeJS.ProcessEnv = process.env): boolean {
  const single = env.HYPERCRAWL_PROXY?.trim();
  if (single) return isIpRoyalProxy(single, env);
  const pool = envProxyPoolUrls(env);
  return pool.length > 0 && pool.every((p) => isIpRoyalProxy(p, env));
}

/** Resolve the proxy URL for a fetch: an explicit option wins, else the environment. */
export function resolveProxyUrl(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return explicit ?? nextEnvProxy(env);
}
