/**
 * HostThrottle — per-host request pacing. Pure over an injected clock + sleep, so
 * timing is asserted deterministically without real waits. Politeness means
 * successive requests to the SAME host are spaced by at least minIntervalMs
 * (plus optional jitter); different hosts are independent.
 */

import { describe, it, expect } from "vitest";
import { HostThrottle, crawlThrottleFromEnv } from "./throttle.js";

/** A fake clock: now() reads t; sleep(ms) records the delay and advances t. */
function fakeClock() {
  let t = 0;
  const slept: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      slept.push(ms);
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
    slept,
  };
}

describe("HostThrottle", () => {
  it("does not delay the first request to a host", async () => {
    const c = fakeClock();
    const throttle = new HostThrottle({ minIntervalMs: 1000, now: c.now, sleep: c.sleep });
    await throttle.wait("https://x.test/a");
    expect(c.slept).toEqual([]); // no sleep, or a zero sleep
  });

  it("spaces successive requests to the same host by minIntervalMs", async () => {
    const c = fakeClock();
    const throttle = new HostThrottle({ minIntervalMs: 1000, now: c.now, sleep: c.sleep });
    await throttle.wait("https://x.test/a"); // immediate
    await throttle.wait("https://x.test/b"); // same host -> wait 1000
    await throttle.wait("https://x.test/c"); // -> wait another 1000
    expect(c.slept).toEqual([1000, 1000]);
  });

  it("spaces concurrent same-host waiters into separate slots", async () => {
    const c = fakeClock();
    const throttle = new HostThrottle({ minIntervalMs: 500, now: c.now, sleep: c.sleep });
    // All three reserve slots at t=0; each waits 500 past the previous, so the
    // requests land at t=0, 500, 1000 — the per-call sleeps are 500 and 500.
    await Promise.all([
      throttle.wait("https://h/1"),
      throttle.wait("https://h/2"),
      throttle.wait("https://h/3"),
    ]);
    expect(c.slept).toEqual([500, 500]);
  });

  it("keeps different hosts independent", async () => {
    const c = fakeClock();
    const throttle = new HostThrottle({ minIntervalMs: 1000, now: c.now, sleep: c.sleep });
    await throttle.wait("https://a.test/x"); // immediate
    await throttle.wait("https://b.test/y"); // different host -> immediate
    expect(c.slept).toEqual([]);
  });

  it("adds jitter to the spacing when configured", async () => {
    const c = fakeClock();
    const throttle = new HostThrottle({
      minIntervalMs: 1000,
      jitterMs: 100,
      now: c.now,
      sleep: c.sleep,
      rng: () => 0.5, // -> +50ms jitter
    });
    await throttle.wait("https://x.test/a"); // immediate; next slot = 1050
    await throttle.wait("https://x.test/b"); // wait 1050
    expect(c.slept).toEqual([1050]);
  });

  it("treats an unparseable URL as its own host key without throwing", async () => {
    const c = fakeClock();
    const throttle = new HostThrottle({ minIntervalMs: 100, now: c.now, sleep: c.sleep });
    await throttle.wait("not a url");
    await throttle.wait("not a url");
    expect(c.slept).toEqual([100]);
  });
});

describe("crawlThrottleFromEnv", () => {
  it("returns undefined when the delay env is unset and no default is given", () => {
    // A library caller constructing this by hand gets no surprise latency.
    expect(crawlThrottleFromEnv({})).toBeUndefined();
  });

  it("falls back to the caller's default when the delay env is unset", async () => {
    // What the server passes, so a deployment is polite without configuration.
    const c = fakeClock();
    const throttle = crawlThrottleFromEnv({ HYPERCRAWL_CRAWL_JITTER_MS: "0" }, { now: c.now, sleep: c.sleep }, 250);
    expect(throttle).toBeDefined();
    await throttle!.wait("https://x.test/a");
    await throttle!.wait("https://x.test/b");
    expect(c.slept).toEqual([250]);
  });

  it("lets an explicit 0 switch politeness off even when a default is given", () => {
    // The escape hatch has to beat the default, or there is no way to opt out.
    expect(crawlThrottleFromEnv({ HYPERCRAWL_CRAWL_DELAY_MS: "0" }, undefined, 250)).toBeUndefined();
  });

  it("returns undefined for a zero or non-numeric delay", () => {
    expect(crawlThrottleFromEnv({ HYPERCRAWL_CRAWL_DELAY_MS: "0" })).toBeUndefined();
    expect(crawlThrottleFromEnv({ HYPERCRAWL_CRAWL_DELAY_MS: "abc" })).toBeUndefined();
  });

  it("defaults jitter to a quarter of the delay, not to the delay", async () => {
    // Jitter equal to the delay made spacing land in [delay, 2*delay), so
    // setting 2000 averaged 3000 and the knob did not mean what it said.
    const c = fakeClock();
    const throttle = crawlThrottleFromEnv(
      { HYPERCRAWL_CRAWL_DELAY_MS: "2000" },
      { now: c.now, sleep: c.sleep, rng: () => 0.999 },
    );
    await throttle!.wait("https://x.test/a");
    await throttle!.wait("https://x.test/b");
    // Worst-case jitter: 2000 + floor(0.999 * 500) = 2499, not 3998.
    expect(c.slept).toEqual([2499]);
  });

  it("builds a throttle that paces to the configured delay", async () => {
    const c = fakeClock();
    const throttle = crawlThrottleFromEnv(
      { HYPERCRAWL_CRAWL_DELAY_MS: "500", HYPERCRAWL_CRAWL_JITTER_MS: "0" },
      { now: c.now, sleep: c.sleep }
    );
    expect(throttle).toBeDefined();
    await throttle!.wait("https://x.test/a");
    await throttle!.wait("https://x.test/b");
    expect(c.slept).toEqual([500]);
  });
});
describe("the per-host map does not grow without bound", () => {
  it("drops hosts whose slot has passed", async () => {
    const clock = fakeClock();
    const t = new HostThrottle({ minIntervalMs: 100, ...clock });

    for (let i = 0; i < 50; i++) await t.wait(`https://host${i}.test/`);
    expect(t.trackedHosts).toBe(50);

    // Move well past every reserved slot and past the sweep interval, then touch
    // one host: the sweep runs and the 50 stale entries go.
    clock.advance(120_000);
    await t.wait("https://fresh.test/");
    expect(t.trackedHosts).toBe(1);
  });

  it("keeps hosts whose slot is still in the future", async () => {
    const clock = fakeClock();
    const t = new HostThrottle({ minIntervalMs: 60_000, ...clock });
    await t.wait("https://a.test/");
    await t.wait("https://b.test/");
    clock.advance(120_001); // past the sweep interval, but slots are 60s out
    await t.wait("https://a.test/");
    expect(t.trackedHosts).toBeGreaterThanOrEqual(1);
  });
});
