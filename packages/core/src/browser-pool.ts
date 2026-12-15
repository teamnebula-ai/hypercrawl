/**
 * @hypercrawl/core — browser-pool.ts
 *
 * A bounded, recycling lease pool for browser instances.
 *
 * WHY THIS EXISTS — measured on hypercrawl-vm (e2-medium: 2 vCPU, 3.9 GB) on
 * 2026-09-14. Every capture used to call `chromium.launch()` for itself, with nothing
 * anywhere bounding how many ran at once. Each launch costs **6 OS processes and
 * ~460 MB RSS**, so:
 *
 *     4 concurrent captures  -> 24 processes, ~1.7 GB
 *    10 concurrent captures  -> 60 processes, ~4.6 GB   (box has ~2.5 GB free)
 *
 * Past roughly a dozen in flight the box is out of memory and the run collapses in the
 * order the failing session reported it: individual fetches start timing out, then a
 * fetch of example.com dies with "Connection closed" as Chromium is OOM-killed
 * mid-handshake, then the MCP server itself stops answering. Nothing leaked — the
 * teardown path was always correct — the machine was simply asked to run more browsers
 * than it can hold. A cap is the fix; no amount of tidier cleanup substitutes for one.
 *
 * Two mechanisms, deliberately separable:
 *
 *  - **Cap.** At most `maxConcurrency` leases exist at once; further callers queue
 *    (FIFO) rather than launching. This is the load-bearing half, and it is what turns
 *    an overload into slower-but-correct service instead of an outage.
 *  - **Recycling.** A browser is reused by later leases and retired after `maxUses`
 *    captures, or immediately when a lease reports failure or it disconnects. Reuse
 *    removes a ~1 s launch from most captures; the use cap keeps a long-lived Chromium
 *    from accumulating the memory that made per-launch attractive in the first place.
 *    Contexts stay per-capture, so reuse never shares cookies or storage between jobs.
 *
 * The module is generic over a minimal browser shape and takes its clock and launcher
 * by injection, so the whole policy is unit-testable with fakes and never opens a real
 * browser in tests.
 */

import { cpus } from "node:os";

/** The slice of a Playwright/Puppeteer Browser this pool needs. */
export interface PoolableBrowser {
  close(): Promise<void>;
  /** Playwright exposes this; when absent the browser is assumed live. */
  isConnected?(): boolean;
}

export interface BrowserPoolOptions {
  /** Max browsers alive at once. Default {@link defaultMaxConcurrency}. */
  maxConcurrency?: number;
  /** Retire a browser after this many leases. Default 20. */
  maxUses?: number;
  /** How long a queued caller waits for a slot before failing. Default 60_000 ms. */
  queueTimeoutMs?: number;
  /** Reuse browsers across leases (default true; false = launch per lease, still capped). */
  reuse?: boolean;
}

/** A checked-out browser. Exactly one of `release` must be called, exactly once. */
export interface BrowserLease<B> {
  browser: B;
  /**
   * Return the browser. `ok: false` retires it instead of returning it to the idle
   * set — a capture that failed may have left the browser wedged, and handing that to
   * the next caller turns one failure into many.
   */
  release(ok: boolean): Promise<void>;
}

/**
 * Default cap, sized from the host's CPU count and clamped to [2, 6].
 *
 * Clamped low because the real ceiling is memory, not cores: at ~460 MB per browser,
 * six is already ~2.8 GB. Clamped at 2 rather than 1 so a single stuck capture cannot
 * serialize the whole server. Override with HYPERCRAWL_BROWSER_MAX_CONCURRENCY.
 */
export function defaultMaxConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.HYPERCRAWL_BROWSER_MAX_CONCURRENCY);
  if (Number.isFinite(raw) && raw >= 1) return Math.floor(raw);
  let n = 2;
  try {
    n = cpus().length || 2;
  } catch {
    n = 2;
  }
  return Math.max(2, Math.min(6, n));
}

/** Read the per-browser lease budget (HYPERCRAWL_BROWSER_MAX_USES, default 20). */
export function defaultMaxUses(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.HYPERCRAWL_BROWSER_MAX_USES);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 20;
}

interface Entry<B> {
  browser: B;
  uses: number;
}

interface Waiter {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Close a browser, returning once it is gone. Playwright's close() can fail to settle after
 * the process has in fact exited (seen with several closed contexts that each had a CDP
 * session), which hung closeBrowserPools; so this also returns once the browser reports
 * itself disconnected, and in any case after `maxMs`.
 */
async function closeBrowser(browser: PoolableBrowser, maxMs = 15_000): Promise<void> {
  const closing = browser.close().catch(() => {});
  if (!browser.isConnected) {
    await closing;
    return;
  }
  let timer: ReturnType<typeof setInterval> | undefined;
  const started = Date.now();
  const gone = new Promise<void>((resolve) => {
    timer = setInterval(() => {
      if (browser.isConnected?.() === false || Date.now() - started > maxMs) resolve();
    }, 50);
    // Never hold the process open just to watch a close.
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  try {
    await Promise.race([closing, gone]);
  } finally {
    clearInterval(timer);
  }
}

export class BrowserPool<B extends PoolableBrowser> {
  private idle: Entry<B>[] = [];
  /**
   * Slots currently held. Incremented in the SAME synchronous turn as the decision to
   * admit — never after an await. Counting leased browsers instead would let a burst
   * slip past the gate: each caller would pass the check, then suspend on `launch()`,
   * and the next would still read zero. The cap has to hold under exactly that burst.
   */
  private inUse = 0;
  private waiters: Waiter[] = [];
  private readonly max: number;
  private readonly maxUses: number;
  private readonly queueTimeoutMs: number;
  private readonly reuse: boolean;
  private closed = false;

  constructor(
    private readonly launch: () => Promise<B>,
    opts: BrowserPoolOptions = {},
  ) {
    this.max = opts.maxConcurrency ?? defaultMaxConcurrency();
    this.maxUses = opts.maxUses ?? defaultMaxUses();
    this.queueTimeoutMs = opts.queueTimeoutMs ?? 60_000;
    this.reuse = opts.reuse ?? true;
  }

  /** Browsers alive right now (idle + in use). Test/observability seam. */
  get size(): number {
    return this.idle.length + this.inUse;
  }

  /** Slots currently held. Test/observability seam. */
  get inFlight(): number {
    return this.inUse;
  }

  /** Callers currently queued for a slot. Test/observability seam. */
  get waiting(): number {
    return this.waiters.length;
  }

  /**
   * Check out a browser, waiting for a slot when the pool is at its cap.
   *
   * Waiting is the point: the alternative — launching anyway — is what took the box
   * down. A queued caller fails with a named error after `queueTimeoutMs` rather than
   * queueing forever, so sustained overload surfaces as a clear, attributable error
   * instead of unbounded latency.
   */
  async acquire(): Promise<BrowserLease<B>> {
    if (this.closed) throw new Error("browser pool is closed");
    // The cap counts browsers IN USE, not browsers alive. Gating on the total would
    // deadlock the moment the idle set filled it: idle browsers are nobody's to release,
    // so no slot would ever come free. Capping uses keeps `alive <= max` anyway — a
    // launch only happens when a slot is held and the idle set is empty.
    if (this.inUse >= this.max) {
      // wake() takes the slot on our behalf before resolving, so admission stays atomic.
      await this.waitForSlot();
    } else {
      this.inUse += 1;
    }
    if (this.closed) {
      this.inUse -= 1;
      this.wake();
      throw new Error("browser pool is closed");
    }

    let entry = this.reuse ? this.idle.pop() : undefined;
    // A browser that died while idle (crash, OOM kill) must not be handed out.
    while (entry && entry.browser.isConnected?.() === false) {
      await closeBrowser(entry.browser);
      entry = this.idle.pop();
    }
    if (!entry) {
      try {
        entry = { browser: await this.launch(), uses: 0 };
      } catch (err) {
        // A failed launch must not strand the slot, or the pool bleeds capacity until
        // it deadlocks at zero.
        this.inUse -= 1;
        this.wake();
        throw err;
      }
    }

    entry.uses += 1;
    let released = false;

    return {
      browser: entry.browser,
      release: async (ok: boolean): Promise<void> => {
        if (released) return; // idempotent: a double release must not free two slots
        released = true;
        this.inUse -= 1;
        const retire =
          !ok ||
          this.closed ||
          !this.reuse ||
          entry!.uses >= this.maxUses ||
          entry!.browser.isConnected?.() === false;
        if (retire) {
          await closeBrowser(entry!.browser);
        } else {
          this.idle.push(entry!);
        }
        this.wake();
      },
    };
  }

  /** Close every idle browser and refuse further leases. Leased browsers close on release. */
  async close(): Promise<void> {
    this.closed = true;
    const idle = this.idle;
    this.idle = [];
    for (const w of this.waiters.splice(0)) {
      if (w.timer) clearTimeout(w.timer);
      w.reject(new Error("browser pool is closed"));
    }
    await Promise.all(idle.map((e) => closeBrowser(e.browser)));
  }

  private waitForSlot(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const w: Waiter = { resolve, reject, timer: undefined };
      if (this.queueTimeoutMs > 0 && Number.isFinite(this.queueTimeoutMs)) {
        w.timer = setTimeout(() => {
          const i = this.waiters.indexOf(w);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(
            new Error(
              `timed out after ${this.queueTimeoutMs}ms waiting for a browser slot ` +
                `(cap ${this.max}, HYPERCRAWL_BROWSER_MAX_CONCURRENCY). The server is at ` +
                `capacity — retry, or raise the cap only if the host has the memory ` +
                `(~460MB per browser).`,
            ),
          );
        }, this.queueTimeoutMs);
        // Never hold the process open just to police a queue.
        (w.timer as unknown as { unref?: () => void }).unref?.();
      }
      this.waiters.push(w);
    });
  }

  /** Admit the next queued caller, FIFO, if a slot is genuinely free. */
  private wake(): void {
    while (this.waiters.length > 0 && this.inUse < this.max) {
      const w = this.waiters.shift()!;
      if (w.timer) clearTimeout(w.timer);
      // Claim the slot here, synchronously, so two waiters woken in the same turn
      // cannot both read a free slot and exceed the cap.
      this.inUse += 1;
      w.resolve();
    }
  }
}
