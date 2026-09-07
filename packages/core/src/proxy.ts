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
}

/**
 * Pin a residential proxy to ONE exit IP by naming a session in the username.
 *
 * Residential pools rotate the exit per request, which is what you want for
 * spreading a crawl and actively harmful for anything stateful. A login is the
 * clear case: the password POST and the 2FA callback leave from two different
 * cities, the site reads that as credential stuffing, and the attempt is
 * rejected outright. Observed exactly that on LinkedIn — one attempt reached a
 * normal 2FA prompt, the next was refused at the login form, with nothing
 * changed but the exit IP. Pinning fixed it.
 *
 * Apify, Webshare and Bright Data use a comma-separated parameter inside the
 * username:
 *
 *   groups-RESIDENTIAL,country-US   ->   groups-RESIDENTIAL,country-US,session-<id>
 *
 * IPRoyal uses `_session-<id>` in the password. The helper fills a literal
 * `{session}` placeholder before it checks for an existing marker. An explicit
 * session value keeps its original exit.
 */
export function withProxySession(
  proxy: PlaywrightProxy | undefined,
  sessionId: string | undefined,
): PlaywrightProxy | undefined {
  if (!proxy || !sessionId) return proxy;
  const originalUsername = proxy.username;
  // Nothing to attach a parameter to. Providers that authenticate by IP
  // allowlist have no username, and inventing one would break the auth.
  if (!originalUsername) return proxy;
  // Keep the id to characters every provider accepts.
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  if (!safe) return proxy;

  const username = originalUsername.split("{session}").join(safe);
  const password = proxy.password?.split("{session}").join(safe);
  const templatedProxy = {
    ...proxy,
    username,
    ...(password === undefined ? {} : { password }),
  };

  let hostname = "";
  try {
    hostname = new URL(proxy.server).hostname.toLowerCase();
  } catch {
    // Keep the generic username convention for callers with shorthand server
    // values. Playwright performs the final URL validation.
  }
  if (hostname === "iproyal.com" || hostname.endsWith(".iproyal.com")) {
    const iproyalPassword = templatedProxy.password ?? "";
    if (/(^|_)session-/.test(iproyalPassword)) return templatedProxy;
    return { ...templatedProxy, password: `${iproyalPassword}_session-${safe}` };
  }

  if (/(^|,)session-/.test(username)) return templatedProxy;
  return { ...templatedProxy, username: `${username},session-${safe}` };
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
 * as {@link ProxyPool}. Returns undefined when none is set.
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
  return envPool?.next();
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

/** Resolve the proxy URL for a fetch: an explicit option wins, else the environment. */
export function resolveProxyUrl(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return explicit ?? nextEnvProxy(env);
}
