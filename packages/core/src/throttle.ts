/**
 * Per-host request throttle — the politeness the crawler lacked (it had only a
 * concurrency cap and a page budget, no inter-request delay). `wait(url)` spaces
 * successive requests to the SAME host by at least `minIntervalMs` (plus optional
 * jitter), while different hosts stay independent, so a crawl never hammers one
 * target regardless of wave concurrency.
 *
 * Concurrency-safe: each caller reserves the next free slot synchronously (before
 * awaiting), so N concurrent waiters for one host are spaced into N slots rather
 * than all firing at once. The clock and sleep are injected, so pacing is
 * unit-tested deterministically with no real waits.
 */

export interface HostThrottleOptions {
  /** Minimum ms between requests to a given host. */
  minIntervalMs: number;
  /** Extra random spacing in [0, jitterMs) added after each request. Default 0. */
  jitterMs?: number;
  /**
   * The delay the site itself asks for, in ms (robots.txt `Crawl-delay`). A host is
   * spaced by the longer of this and `minIntervalMs`. Omit to use `minIntervalMs` alone.
   */
  siteDelayMs?: (url: string) => Promise<number>;
  /**
   * For this long after a URL takes its host's slot with `wait(url, { grantsGrace: true })` (a
   * plain GET whose page may be rendered next), ONE re-request of that same URL does not take
   * a slot and does not wait out the site's Crawl-delay: it is spaced only by `minIntervalMs` from
   * the host's previous request. A crawl then a data call (a plain GET then a render of one page)
   * is one visit to the page, not separate requests a Crawl-delay should space. The grace is used
   * up by that one re-request: any further request of the URL takes a normal slot, so one URL is
   * never sent more than twice per Crawl-delay. The re-request also moves the host's next slot
   * out by `minIntervalMs`, so it never shares an instant with another URL's request. Every other
   * URL on the host is still spaced by the longer of both delays. A slot taken without
   * `grantsGrace` (an escalation rung: a retry at the site, not part of one visit) offers no
   * grace. Default 0 (off).
   */
  sameUrlGraceMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  rng?: () => number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function hostKey(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url; // unparseable — key on the raw string so it still self-paces
  }
}

export class HostThrottle {
  private readonly minIntervalMs: number;
  private readonly jitterMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly rng: () => number;
  private readonly siteDelayMs: ((url: string) => Promise<number>) | undefined;
  private readonly sameUrlGraceMs: number;
  /** The URL that last took each host's slot, that slot's time, and whether its one grace re-request is used. */
  private readonly lastSlot = new Map<string, { url: string; at: number; used: boolean }>();
  /** Earliest time the NEXT request to a host may run. */
  private readonly nextAt = new Map<string, number>();
  /**
   * Earliest time any request to a host may run by HyperCrawl's own delay alone (no site delay).
   * A grace re-request is held to this, so it keeps `minIntervalMs` from every other request.
   */
  private readonly ownNextAt = new Map<string, number>();
  /** A host's site-delay lookup that a first request did not wait for. */
  private readonly pendingSite = new Map<string, Promise<number>>();
  /** Sweep bookkeeping — see `sweep()`. */
  private sweepAt = 0;

  constructor(opts: HostThrottleOptions) {
    this.minIntervalMs = Math.max(0, opts.minIntervalMs);
    this.jitterMs = Math.max(0, opts.jitterMs ?? 0);
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? defaultSleep;
    this.rng = opts.rng ?? Math.random;
    this.siteDelayMs = opts.siteDelayMs;
    this.sameUrlGraceMs = Math.max(0, opts.sameUrlGraceMs ?? 0);
  }

  /**
   * Drop hosts whose next slot is already in the past.
   *
   * An entry only carries meaning until its slot passes; after that a fresh
   * `wait()` for that host computes the same answer from `now()`. Without this
   * the map holds every distinct host for the life of the process, and this runs
   * in a long-lived server, so a broad crawl leaks one entry per host forever.
   *
   * Swept at most once per interval rather than on every call, so the common
   * path stays O(1).
   */
  private sweep(t: number): void {
    if (t < this.sweepAt) return;
    this.sweepAt = t + Math.max(this.minIntervalMs, 60_000);
    for (const [host, at] of this.nextAt) {
      if (at <= t) this.nextAt.delete(host);
    }
    for (const [host, at] of this.ownNextAt) {
      if (at <= t) this.ownNextAt.delete(host);
    }
    for (const [host, last] of this.lastSlot) {
      if (t - last.at > this.sameUrlGraceMs) this.lastSlot.delete(host);
    }
  }

  /** How many hosts are currently tracked. Exposed for tests and diagnostics. */
  get trackedHosts(): number {
    return this.nextAt.size;
  }

  /**
   * Resolve once it is polite to request `url`'s host.
   *
   * The site's own delay (robots.txt Crawl-delay) only spaces a request from the one before
   * it, so a host's FIRST request does not wait for that lookup: the lookup starts at once, the
   * request goes, and the delay is applied to the host's next slot when the lookup lands. A
   * second request to the host waits for the lookup if it is still running, so the spacing the
   * site asks for is honored from the second request on.
   */
  async wait(url: string, opts: { grantsGrace?: boolean } = {}): Promise<void> {
    const host = hostKey(url);
    if (this.sameUrlGraceMs > 0) {
      const last = this.lastSlot.get(host);
      const t = this.now();
      if (last && !last.used && last.url === url && t - last.at <= this.sameUrlGraceMs) {
        // Never ahead of the slot it follows (that request may still be waiting for it), and
        // spaced from every other request to the host by HyperCrawl's own delay. The host's next
        // slot keeps the site's Crawl-delay and moves out only if our own delay needs it to.
        last.used = true;
        const at = Math.max(t, this.ownNextAt.get(host) ?? t);
        const after = at + this.minIntervalMs;
        this.ownNextAt.set(host, after);
        this.nextAt.set(host, Math.max(this.nextAt.get(host) ?? after, after));
        if (at > t) await this.sleep(at - t);
        return;
      }
    }
    let siteDelay = 0;
    if (this.siteDelayMs) {
      const pending = this.pendingSite.get(host);
      if (pending) {
        siteDelay = await pending;
      } else if (!this.nextAt.has(host)) {
        const startedAt = this.now();
        const lookup = Promise.resolve()
          .then(() => this.siteDelayMs!(url))
          .then((d) => Math.max(0, Number.isFinite(d) ? d : 0), () => 0);
        this.pendingSite.set(host, lookup);
        void lookup.then((d) => {
          if (this.pendingSite.get(host) === lookup) this.pendingSite.delete(host);
          const next = this.nextAt.get(host);
          const floor = startedAt + Math.max(this.minIntervalMs, d);
          if (next !== undefined && next < floor) this.nextAt.set(host, floor);
        });
      } else {
        siteDelay = await Promise.resolve()
          .then(() => this.siteDelayMs!(url))
          .then((d) => Math.max(0, Number.isFinite(d) ? d : 0), () => 0);
      }
    }
    // The slot below is read and reserved with no await in between, so concurrent callers
    // for one host take separate slots.
    const interval = Math.max(this.minIntervalMs, siteDelay);
    const t = this.now();
    this.sweep(t);
    const earliest = this.nextAt.get(host) ?? t;
    const slot = Math.max(t, earliest, this.ownNextAt.get(host) ?? t);
    // Reserve the following slot BEFORE awaiting, so a concurrent caller for the
    // same host takes the next one rather than colliding on this instant.
    const jitter = this.jitterMs > 0 ? Math.floor(this.rng() * this.jitterMs) : 0;
    this.nextAt.set(host, slot + interval + jitter);
    if (this.sameUrlGraceMs > 0) {
      this.ownNextAt.set(host, slot + this.minIntervalMs + jitter);
      if (opts.grantsGrace) this.lastSlot.set(host, { url, at: slot, used: false });
      else this.lastSlot.delete(host);
    }
    const delay = slot - t;
    if (delay > 0) await this.sleep(delay);
  }
}

type Env = Record<string, string | undefined>;

/**
 * Default spacing for a deployment that has not said otherwise.
 *
 * The library still injects no latency unless a caller asks for it — importing
 * `HostThrottle` and never constructing one gets you the old behaviour, and the
 * async executor is unaffected. But a long-lived server crawling other people's
 * sites should not need a deployment to remember an env var before it stops
 * hammering one host. `HYPERCRAWL_CRAWL_DELAY_MS=0` turns it off explicitly.
 */
export const DEFAULT_CRAWL_DELAY_MS = 250;

/**
 * Jitter as a share of the delay, when the deployment does not set it.
 *
 * A jitter equal to the delay makes spacing land in [delay, 2*delay), so
 * setting 2000 gets you an average of 3000 and the knob does not mean what it
 * says. A quarter keeps the de-synchronisation that jitter is for while leaving
 * the configured number recognisable: 2000 averages 2250.
 */
export const DEFAULT_JITTER_FRACTION = 0.25;

/**
 * The server's same-URL grace (see `HostThrottleOptions.sameUrlGraceMs`): as long as the server
 * reuses a plain-fetched page, so crawl then data on one URL never waits out a Crawl-delay.
 */
export const SAME_URL_GRACE_MS = 30_000;

/**
 * Build a per-host crawl throttle from env.
 *
 * `defaultDelayMs` is what an unset `HYPERCRAWL_CRAWL_DELAY_MS` means. It is 0
 * here — a library caller constructing this by hand gets no surprise latency —
 * and the server passes `DEFAULT_CRAWL_DELAY_MS` so a deployment is polite
 * without having to be configured. `HYPERCRAWL_CRAWL_DELAY_MS=0` turns off
 * HyperCrawl's own delay.
 *
 * `siteDelayMs` supplies the delay a site asks for (robots.txt `Crawl-delay`).
 * When it is given, the throttle exists even with HyperCrawl's delay at 0, so a
 * site's own request is still honored. Returns undefined only when both are absent.
 *
 * `HYPERCRAWL_CRAWL_JITTER_MS` defaults to `DEFAULT_JITTER_FRACTION` of the
 * delay. `clock` overrides now/sleep/rng for deterministic tests.
 */
export function crawlThrottleFromEnv(
  env: Env = process.env,
  clock?: { now?: () => number; sleep?: (ms: number) => Promise<void>; rng?: () => number },
  defaultDelayMs = 0,
  siteDelayMs?: (url: string) => Promise<number>,
): HostThrottle | undefined {
  const raw = env.HYPERCRAWL_CRAWL_DELAY_MS;
  const parsed = Number(raw);
  // Unset or unparseable falls back to the caller's default; an explicit number
  // wins, including 0, which turns HyperCrawl's own delay off.
  const resolved =
    raw === undefined || raw === "" || !Number.isFinite(parsed) ? defaultDelayMs : parsed;
  const delay = Number.isFinite(resolved) && resolved > 0 ? resolved : 0;
  if (delay === 0 && !siteDelayMs) return undefined;
  const rawJitter = Number(env.HYPERCRAWL_CRAWL_JITTER_MS);
  const jitterMs =
    Number.isFinite(rawJitter) && rawJitter >= 0
      ? rawJitter
      : Math.round(delay * DEFAULT_JITTER_FRACTION);
  return new HostThrottle({
    minIntervalMs: delay,
    jitterMs,
    sameUrlGraceMs: SAME_URL_GRACE_MS,
    ...(siteDelayMs ? { siteDelayMs } : {}),
    ...(clock?.now ? { now: clock.now } : {}),
    ...(clock?.sleep ? { sleep: clock.sleep } : {}),
    ...(clock?.rng ? { rng: clock.rng } : {}),
  });
}
