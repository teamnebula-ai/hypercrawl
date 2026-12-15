/**
 * HostThrottle — per-host request pacing. Pure over an injected clock + sleep, so
 * timing is asserted deterministically without real waits. Politeness means
 * successive requests to the SAME host are spaced by at least minIntervalMs
 * (plus optional jitter); different hosts are independent.
 */

import { describe, it, expect, vi } from "vitest";
import { HostThrottle, crawlThrottleFromEnv } from "./throttle.js";
import { RobotsDelayCache } from "./robots-delay.js";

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

/**
 * A site can ask for its own spacing with robots.txt `Crawl-delay`. The throttle
 * spaces each host by the longer of that and HyperCrawl's own delay.
 */
describe("HostThrottle with a site delay", () => {
  it("uses the site's delay when it is longer than ours", async () => {
    const c = fakeClock();
    const throttle = new HostThrottle({
      minIntervalMs: 250,
      siteDelayMs: async () => 5_000,
      now: c.now,
      sleep: c.sleep,
    });

    await throttle.wait("https://slow.test/a");
    await throttle.wait("https://slow.test/b");

    expect(c.slept).toEqual([5_000]);
  });

  it("uses our delay when it is longer than the site's", async () => {
    const c = fakeClock();
    const siteDelayMs = vi.fn(async () => 100);
    const throttle = new HostThrottle({
      minIntervalMs: 1_000,
      siteDelayMs,
      now: c.now,
      sleep: c.sleep,
    });

    await throttle.wait("https://fast.test/a");
    await throttle.wait("https://fast.test/b");

    expect(siteDelayMs).toHaveBeenCalledWith("https://fast.test/a");
    expect(siteDelayMs.mock.calls.length).toBeGreaterThanOrEqual(1); // the first lookup may serve both waits
    expect(c.slept).toEqual([1_000]);
  });

  it("still spaces concurrent callers for one host into separate slots", async () => {
    // A frozen clock: every caller reserves at t=0, and sleep records when it would wake.
    const wakeAt: number[] = [];
    const throttle = new HostThrottle({
      minIntervalMs: 0,
      siteDelayMs: async () => 2_000,
      now: () => 0,
      sleep: async (ms) => void wakeAt.push(ms),
    });

    await Promise.all([
      throttle.wait("https://slow.test/1"),
      throttle.wait("https://slow.test/2"),
      throttle.wait("https://slow.test/3"),
    ]);

    expect([...wakeAt].sort((a, b) => a - b)).toEqual([2_000, 4_000]);
  });

  it("looks robots.txt up once per host through RobotsDelayCache", async () => {
    const c = fakeClock();
    const fetchText = vi.fn(async () => "User-agent: *\nCrawl-delay: 3");
    const robots = new RobotsDelayCache({ fetchText, now: c.now });
    const throttle = new HostThrottle({
      minIntervalMs: 250,
      siteDelayMs: (u) => robots.delayMs(u),
      now: c.now,
      sleep: c.sleep,
    });

    await throttle.wait("https://site.test/a");
    await throttle.wait("https://site.test/b");
    await throttle.wait("https://site.test/c");

    expect(fetchText).toHaveBeenCalledTimes(1);
    expect(c.slept).toEqual([3_000, 3_000]);
  });
});

describe("crawlThrottleFromEnv with a site delay", () => {
  it("keeps honoring the site's delay when HYPERCRAWL_CRAWL_DELAY_MS=0 turns ours off", async () => {
    const c = fakeClock();
    const throttle = crawlThrottleFromEnv(
      { HYPERCRAWL_CRAWL_DELAY_MS: "0" },
      { now: c.now, sleep: c.sleep },
      250,
      async () => 1_500,
    );

    expect(throttle).toBeDefined();
    await throttle!.wait("https://site.test/a");
    await throttle!.wait("https://site.test/b");
    expect(c.slept).toEqual([1_500]);
  });

  it("paces at ours when the site asks for nothing", async () => {
    const c = fakeClock();
    const throttle = crawlThrottleFromEnv(
      { HYPERCRAWL_CRAWL_JITTER_MS: "0" },
      { now: c.now, sleep: c.sleep },
      250,
      async () => 0,
    );

    await throttle!.wait("https://site.test/a");
    await throttle!.wait("https://site.test/b");
    expect(c.slept).toEqual([250]);
  });
});

describe("HostThrottle first request does not wait on the site delay lookup", () => {
  it("lets the first request to a host go while the lookup is still pending, and holds the second for it", async () => {
    const c = fakeClock();
    let release!: (ms: number) => void;
    const lookup = vi.fn(() => new Promise<number>((r) => (release = r)));
    const throttle = new HostThrottle({ minIntervalMs: 250, siteDelayMs: lookup, now: c.now, sleep: c.sleep });
    await throttle.wait("https://x.test/a"); // resolves although the lookup never has
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(c.slept).toEqual([]);
    const second = throttle.wait("https://x.test/b");
    let done = false;
    void second.then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false); // the second request waits for the site's delay
    release(2000);
    await second;
    expect(c.slept).toEqual([2000]); // spaced by the site's Crawl-delay from the first request
  });

  it("still spaces the second request by the longer of both delays when the lookup is already done", async () => {
    const c = fakeClock();
    const throttle = new HostThrottle({ minIntervalMs: 250, siteDelayMs: async () => 3000, now: c.now, sleep: c.sleep });
    await throttle.wait("https://x.test/a");
    c.advance(100);
    await throttle.wait("https://x.test/b");
    expect(c.slept).toEqual([2900]);
  });

  it("the second request cannot slip in before a slow lookup lands (same host, concurrent)", async () => {
    const c = fakeClock();
    let release!: (ms: number) => void;
    const throttle = new HostThrottle({ minIntervalMs: 250, siteDelayMs: () => new Promise<number>((r) => (release = r)), now: c.now, sleep: c.sleep });
    await throttle.wait("https://x.test/a");
    const b = throttle.wait("https://x.test/b");
    const d = throttle.wait("https://x.test/c");
    release(1000);
    await Promise.all([b, d]);
    expect(c.slept.reduce((x, y) => x + y, 0)).toBeGreaterThanOrEqual(1000 + 1000);
  });

  it("a failed lookup is treated as no site delay", async () => {
    const c = fakeClock();
    const throttle = new HostThrottle({ minIntervalMs: 250, siteDelayMs: async () => { throw new Error("boom"); }, now: c.now, sleep: c.sleep });
    await throttle.wait("https://x.test/a");
    await throttle.wait("https://x.test/b");
    expect(c.slept).toEqual([250]);
  });
});
