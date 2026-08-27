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
  /** Earliest time the NEXT request to a host may run. */
  private readonly nextAt = new Map<string, number>();
  /** Sweep bookkeeping — see `sweep()`. */
  private sweepAt = 0;

  constructor(opts: HostThrottleOptions) {
    this.minIntervalMs = Math.max(0, opts.minIntervalMs);
    this.jitterMs = Math.max(0, opts.jitterMs ?? 0);
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? defaultSleep;
    this.rng = opts.rng ?? Math.random;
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
  }

  /** How many hosts are currently tracked. Exposed for tests and diagnostics. */
  get trackedHosts(): number {
    return this.nextAt.size;
  }

  /** Resolve once it is polite to request `url`'s host. */
  async wait(url: string): Promise<void> {
    const host = hostKey(url);
    const t = this.now();
    this.sweep(t);
    const earliest = this.nextAt.get(host) ?? t;
    const slot = Math.max(t, earliest);
    // Reserve the following slot BEFORE awaiting, so a concurrent caller for the
    // same host takes the next one rather than colliding on this instant.
    const jitter = this.jitterMs > 0 ? Math.floor(this.rng() * this.jitterMs) : 0;
    this.nextAt.set(host, slot + this.minIntervalMs + jitter);
    const delay = slot - t;
    if (delay > 0) await this.sleep(delay);
  }
}

type Env = Record<string, string | undefined>;

/**
 * Build a per-host crawl throttle from env, or undefined when politeness is not
 * configured. Politeness is OPT-IN: the crawl library never injects per-request
 * latency by default (that would surprise every caller, including the async
 * executor) — the deployment sets `HYPERCRAWL_CRAWL_DELAY_MS` to a polite value.
 * `HYPERCRAWL_CRAWL_JITTER_MS` defaults to the delay, so spacing lands in
 * [delay, 2*delay). A zero, missing, or non-numeric delay disables throttling.
 * `clock` overrides now/sleep/rng for deterministic tests.
 */
export function crawlThrottleFromEnv(
  env: Env = process.env,
  clock?: { now?: () => number; sleep?: (ms: number) => Promise<void>; rng?: () => number },
): HostThrottle | undefined {
  const delay = Number(env.HYPERCRAWL_CRAWL_DELAY_MS);
  if (!Number.isFinite(delay) || delay <= 0) return undefined;
  const rawJitter = Number(env.HYPERCRAWL_CRAWL_JITTER_MS);
  const jitterMs = Number.isFinite(rawJitter) && rawJitter >= 0 ? rawJitter : delay;
  return new HostThrottle({
    minIntervalMs: delay,
    jitterMs,
    ...(clock?.now ? { now: clock.now } : {}),
    ...(clock?.sleep ? { sleep: clock.sleep } : {}),
    ...(clock?.rng ? { rng: clock.rng } : {}),
  });
}
