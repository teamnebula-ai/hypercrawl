/**
 * @hypercrawl/core — browser-pool.test.ts
 *
 * The pool exists to stop the 2026-09-14 collapse (60 Chromium processes / 4.6 GB from
 * ten concurrent captures on a 3.9 GB box), so the load-bearing test is the BURST one:
 * many callers arriving at once must never exceed the cap. Fakes throughout — no real
 * browser is launched.
 */

import { describe, it, expect } from "vitest";
import { BrowserPool, defaultMaxConcurrency, defaultMaxUses, type PoolableBrowser } from "./browser-pool.js";

class FakeBrowser implements PoolableBrowser {
  closed = false;
  connected = true;
  async close(): Promise<void> {
    this.closed = true;
  }
  isConnected(): boolean {
    return this.connected;
  }
}

/** A launcher that records every browser it made and can be made deliberately slow. */
function launcher(delayMs = 0) {
  const made: FakeBrowser[] = [];
  const launch = async (): Promise<FakeBrowser> => {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    const b = new FakeBrowser();
    made.push(b);
    return b;
  };
  return { launch, made };
}

describe("BrowserPool — the cap", () => {
  it("never exceeds the cap under a simultaneous burst", async () => {
    // The regression that matters: every caller arrives before any has finished
    // launching. A pool that counted leased browsers (added AFTER the await) would let
    // all ten through here.
    const { launch, made } = launcher(5);
    const pool = new BrowserPool(launch, { maxConcurrency: 3, queueTimeoutMs: 5000 });

    let live = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 10 }, async () => {
        const lease = await pool.acquire();
        live += 1;
        peak = Math.max(peak, live);
        await new Promise((r) => setTimeout(r, 5));
        live -= 1;
        await lease.release(true);
      }),
    );

    expect(peak).toBe(3);
    expect(made.length).toBeLessThanOrEqual(3); // and reuse means we launch at most the cap
    expect(pool.inFlight).toBe(0);
  });

  it("queues rather than launching once the cap is reached", async () => {
    const { launch } = launcher();
    const pool = new BrowserPool(launch, { maxConcurrency: 1, queueTimeoutMs: 5000 });
    const a = await pool.acquire();
    let second = false;
    const pending = pool.acquire().then((l) => {
      second = true;
      return l;
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(second).toBe(false); // still queued, not launched
    expect(pool.waiting).toBe(1);

    await a.release(true);
    const b = await pending;
    expect(second).toBe(true);
    await b.release(true);
  });

  it("fails a queued caller with a named error instead of waiting forever", async () => {
    const { launch } = launcher();
    const pool = new BrowserPool(launch, { maxConcurrency: 1, queueTimeoutMs: 20 });
    const held = await pool.acquire();

    await expect(pool.acquire()).rejects.toThrow(/waiting for a browser slot/);
    // The timed-out waiter must not leave a phantom slot behind.
    await held.release(true);
    const next = await pool.acquire();
    expect(next.browser).toBeDefined();
    await next.release(true);
  });

  it("frees the slot when a launch fails, instead of bleeding capacity", async () => {
    let calls = 0;
    const pool = new BrowserPool(
      async () => {
        calls += 1;
        if (calls === 1) throw new Error("launch failed");
        return new FakeBrowser();
      },
      { maxConcurrency: 1, queueTimeoutMs: 200 },
    );

    await expect(pool.acquire()).rejects.toThrow("launch failed");
    expect(pool.inFlight).toBe(0);
    const ok = await pool.acquire(); // would time out if the slot had leaked
    await ok.release(true);
  });
});

describe("BrowserPool — configuration", () => {
  it("clamps the default cap to [2, 6] and honours the env override", () => {
    expect(defaultMaxConcurrency({ HYPERCRAWL_BROWSER_MAX_CONCURRENCY: "3" })).toBe(3);
    expect(defaultMaxConcurrency({ HYPERCRAWL_BROWSER_MAX_CONCURRENCY: "0" })).toBeGreaterThanOrEqual(2);
    const d = defaultMaxConcurrency({});
    expect(d).toBeGreaterThanOrEqual(2);
    expect(d).toBeLessThanOrEqual(6);
  });

  it("reads the per-browser lease budget", () => {
    expect(defaultMaxUses({ HYPERCRAWL_BROWSER_MAX_USES: "5" })).toBe(5);
    expect(defaultMaxUses({})).toBe(20);
    expect(defaultMaxUses({ HYPERCRAWL_BROWSER_MAX_USES: "nope" })).toBe(20);
  });
});
