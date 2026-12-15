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

/**
 * Crawl then data on one URL (news.ycombinator.com, Crawl-delay 30): the crawl's plain GET took the
 * host's slot, the data call reused that page, found it short of structured data and rendered the
 * SAME URL, and the render's direct rung waited out the full 30 s Crawl-delay in this throttle.
 * A re-request of the URL that just had the host's slot is part of that one page visit, so it goes
 * at once and takes no slot of its own; any other URL on the host is still spaced by Crawl-delay.
 */
describe("HostThrottle same-URL grace", () => {
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("lets a re-request of the URL that just had the slot go at once, without a slot of its own", async () => {
    const c = fakeClock();
    const throttle = new HostThrottle({ minIntervalMs: 250, siteDelayMs: async () => 30_000, sameUrlGraceMs: 30_000, now: c.now, sleep: c.sleep });
    await throttle.wait("https://news.test/newest", { grantsGrace: true }); // crawl: plain GET
    await settle(); // the robots lookup lands: the next slot is 30 s out
    c.advance(400);
    await throttle.wait("https://news.test/newest"); // data: render of the same page
    expect(c.slept).toEqual([]);
    await throttle.wait("https://news.test/item?id=1"); // another URL on the host still honours Crawl-delay
    expect(c.slept).toEqual([30_000 - 400]);
  });

  it("gives the grace once: a third request of the same URL waits out the Crawl-delay", async () => {
    const c = fakeClock();
    const throttle = new HostThrottle({ minIntervalMs: 1_000, siteDelayMs: async () => 30_000, sameUrlGraceMs: 30_000, now: c.now, sleep: c.sleep });
    await throttle.wait("https://x.test/a", { grantsGrace: true }); // a plain GET
    await settle();
    await throttle.wait("https://x.test/a"); // e.g. the render after a plain GET: our own delay only
    await throttle.wait("https://x.test/a"); // e.g. another escalation rung: a real fetch, paced by the site
    expect(c.slept).toEqual([1_000, 29_000]);
  });

  it("never sends one URL more than twice per Crawl-delay, however often it is asked for", async () => {
    const c = fakeClock();
    const throttle = new HostThrottle({ minIntervalMs: 250, siteDelayMs: async () => 30_000, sameUrlGraceMs: 30_000, now: c.now, sleep: c.sleep });
    const sentAt: number[] = [];
    for (let i = 0; i < 8; i++) {
      await throttle.wait("https://x.test/a", { grantsGrace: true }); // even if every request offers the grace
      sentAt.push(c.now());
      await settle();
    }
    expect(sentAt).toEqual([0, 250, 30_000, 30_250, 60_000, 60_250, 90_000, 90_250]);
    for (const at of sentAt) {
      expect(sentAt.filter((x) => x >= at && x < at + 30_000).length).toBeLessThanOrEqual(2);
    }
  });

  it("a grace re-request still keeps our own spacing from other URLs on the host", async () => {
    let t = 0;
    const slept: number[] = [];
    const throttle = new HostThrottle({
      minIntervalMs: 1_000, sameUrlGraceMs: 30_000, now: () => t,
      sleep: async (ms) => void slept.push(ms), // time does not move: both callers see t = 1
    });
    await throttle.wait("https://x.test/a", { grantsGrace: true });
    t = 1;
    await Promise.all([throttle.wait("https://x.test/a"), throttle.wait("https://x.test/b")]);
    expect(slept).toEqual([999, 1_999]); // a's re-request at 1000, b 1 s after it, never the same instant
  });

  it("a grace re-request after another URL's reservation goes after it, not on it", async () => {
    let t = 0;
    const slept: number[] = [];
    const throttle = new HostThrottle({
      minIntervalMs: 1_000, sameUrlGraceMs: 30_000, now: () => t,
      sleep: async (ms) => void slept.push(ms),
    });
    await throttle.wait("https://x.test/a");
    t = 1;
    await Promise.all([throttle.wait("https://x.test/b", { grantsGrace: true }), throttle.wait("https://x.test/b")]);
    expect(slept).toEqual([999, 1_999]);
  });

  it("only a slot that offers it gives the grace: an escalation rung's retry waits out the Crawl-delay", async () => {
    const c = fakeClock();
    const throttle = new HostThrottle({ minIntervalMs: 250, siteDelayMs: async () => 30_000, sameUrlGraceMs: 30_000, now: c.now, sleep: c.sleep });
    await throttle.wait("https://x.test/a"); // the direct rung
    await settle();
    c.advance(400);
    await throttle.wait("https://x.test/a"); // the residential rung: a retry at the site, not one visit
    expect(c.slept).toEqual([30_000 - 400]);
  });

  it("ends the grace after its window", async () => {
    const c = fakeClock();
    const throttle = new HostThrottle({ minIntervalMs: 60_000, sameUrlGraceMs: 30_000, now: c.now, sleep: c.sleep });
    await throttle.wait("https://x.test/a", { grantsGrace: true });
    c.advance(30_001);
    await throttle.wait("https://x.test/a");
    expect(c.slept).toEqual([60_000 - 30_001]);
  });

  it("is not given for a URL that was not the host's last slot", async () => {
    const c = fakeClock();
    const throttle = new HostThrottle({ minIntervalMs: 1_000, sameUrlGraceMs: 30_000, now: c.now, sleep: c.sleep });
    await throttle.wait("https://x.test/a", { grantsGrace: true });
    await throttle.wait("https://x.test/b", { grantsGrace: true });
    await throttle.wait("https://x.test/a");
    expect(c.slept).toEqual([1_000, 1_000]);
  });

  it("never lets the re-request go ahead of the slot it shares", async () => {
    let t = 0;
    const slept: number[] = [];
    const throttle = new HostThrottle({
      minIntervalMs: 1_000, sameUrlGraceMs: 30_000, now: () => t,
      sleep: async (ms) => void slept.push(ms), // time does not move: both callers see t = 0
    });
    await throttle.wait("https://x.test/a");
    await Promise.all([throttle.wait("https://x.test/b", { grantsGrace: true }), throttle.wait("https://x.test/b")]);
    expect(slept).toEqual([1_000, 2_000]); // the first b at its slot, the second b 1 s after it
  });

  it("is on in the server's throttle (crawlThrottleFromEnv)", async () => {
    const c = fakeClock();
    const throttle = crawlThrottleFromEnv({ HYPERCRAWL_CRAWL_JITTER_MS: "0" }, { now: c.now, sleep: c.sleep }, 250, async () => 30_000);
    await throttle!.wait("https://news.test/newest", { grantsGrace: true });
    await settle();
    c.advance(300);
    await throttle!.wait("https://news.test/newest");
    expect(c.slept).toEqual([]);
    await throttle!.wait("https://news.test/front");
    expect(c.slept).toEqual([30_000 - 300]);
  });
});
