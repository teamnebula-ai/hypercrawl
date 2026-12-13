import { describe, expect, it, vi } from "vitest";
import {
  MAX_ROBOTS_CRAWL_DELAY_MS,
  ROBOTS_DELAY_TTL_MS,
  RobotsDelayCache,
  robotsTextFetchFromEnv,
} from "./robots-delay.js";

function cacheWith(fetchText: (url: string) => Promise<string | null>, extra = {}) {
  let t = 0;
  const log = vi.fn();
  const fetchSpy = vi.fn(fetchText);
  const cache = new RobotsDelayCache({ fetchText: fetchSpy, now: () => t, log, ...extra });
  return { cache, fetchSpy, log, advance: (ms: number) => (t += ms) };
}

describe("RobotsDelayCache", () => {
  it("returns the site's Crawl-delay in ms from /robots.txt on the URL's origin", async () => {
    const { cache, fetchSpy } = cacheWith(async () => "User-agent: *\nCrawl-delay: 4");

    expect(await cache.delayMs("https://site.test/a/b?c=1")).toBe(4_000);
    expect(fetchSpy).toHaveBeenCalledWith("https://site.test/robots.txt");
  });

  it("uses the hypercrawl group over the * group", async () => {
    const { cache } = cacheWith(
      async () => "User-agent: *\nDisallow: /tmp\nCrawl-delay: 30\n\nUser-agent: hypercrawl\nDisallow:\nCrawl-delay: 2",
    );

    expect(await cache.delayMs("https://site.test/")).toBe(2_000);
  });

  it("treats a missing robots.txt as no site delay", async () => {
    const { cache } = cacheWith(async () => null);

    expect(await cache.delayMs("https://site.test/")).toBe(0);
  });

  it("treats an unreachable robots.txt as no site delay", async () => {
    const { cache } = cacheWith(async () => {
      throw new Error("ECONNREFUSED");
    });

    expect(await cache.delayMs("https://site.test/")).toBe(0);
  });

  it("treats a malformed robots.txt as no site delay", async () => {
    const { cache } = cacheWith(async () => "<html><body>Not found</body></html>\nCrawl-delay: 9");

    expect(await cache.delayMs("https://site.test/")).toBe(0);
  });

  it("caps an absurd Crawl-delay and logs that the cap applied", async () => {
    const { cache, log } = cacheWith(async () => "User-agent: *\nCrawl-delay: 86400");

    expect(await cache.delayMs("https://slow.test/")).toBe(MAX_ROBOTS_CRAWL_DELAY_MS);
    expect(MAX_ROBOTS_CRAWL_DELAY_MS).toBe(60_000);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain("https://slow.test");
    expect(log.mock.calls[0]![0]).toContain("86400");
  });

  it("does not log when the delay is under the cap", async () => {
    const { cache, log } = cacheWith(async () => "User-agent: *\nCrawl-delay: 60");

    expect(await cache.delayMs("https://site.test/")).toBe(60_000);
    expect(log).not.toHaveBeenCalled();
  });

  it("fetches robots.txt once per origin until the TTL passes", async () => {
    const { cache, fetchSpy, advance } = cacheWith(async () => "User-agent: *\nCrawl-delay: 1");

    await cache.delayMs("https://site.test/a");
    await cache.delayMs("https://site.test/b");
    advance(ROBOTS_DELAY_TTL_MS - 1);
    await cache.delayMs("https://site.test/c");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await cache.delayMs("https://other.test/");
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    advance(1);
    await cache.delayMs("https://site.test/d");
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(ROBOTS_DELAY_TTL_MS).toBe(60 * 60_000);
  });

  it("caches a failed lookup for the TTL too", async () => {
    const { cache, fetchSpy } = cacheWith(async () => {
      throw new Error("timeout");
    });

    await cache.delayMs("https://down.test/a");
    await cache.delayMs("https://down.test/b");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("shares one in-flight fetch between concurrent callers for an origin", async () => {
    let release!: (txt: string) => void;
    const { cache, fetchSpy } = cacheWith(
      () => new Promise<string>((resolve) => {
        release = resolve;
      }),
    );

    const pending = Promise.all([
      cache.delayMs("https://site.test/1"),
      cache.delayMs("https://site.test/2"),
      cache.delayMs("https://site.test/3"),
    ]);
    release("User-agent: *\nCrawl-delay: 3");

    expect(await pending).toEqual([3_000, 3_000, 3_000]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("asks nothing of a URL it cannot parse or that is not http(s)", async () => {
    const { cache, fetchSpy } = cacheWith(async () => "User-agent: *\nCrawl-delay: 5");

    expect(await cache.delayMs("not a url")).toBe(0);
    expect(await cache.delayMs("data:text/html,hi")).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

/**
 * robots.txt leaves through the exit a page fetch would use, so a proxied deployment
 * never shows its own IP to a site just to read robots.txt.
 */
describe("robotsTextFetchFromEnv", () => {
  it("fetches direct when no proxy is configured", async () => {
    const direct = vi.fn(async () => "User-agent: *");
    const viaProxy = vi.fn(async () => null);

    await robotsTextFetchFromEnv({}, { direct, viaProxy })("https://site.test/robots.txt");

    expect(direct).toHaveBeenCalledWith("https://site.test/robots.txt");
    expect(viaProxy).not.toHaveBeenCalled();
  });

  it("fetches through HYPERCRAWL_PROXY when it is set", async () => {
    const direct = vi.fn(async () => null);
    const viaProxy = vi.fn(async () => "User-agent: *");

    await robotsTextFetchFromEnv(
      { HYPERCRAWL_PROXY: "http://user:pass@proxy.test:8000" },
      { direct, viaProxy },
    )("https://site.test/robots.txt");

    expect(viaProxy).toHaveBeenCalledWith("https://site.test/robots.txt", "http://user:pass@proxy.test:8000");
    expect(direct).not.toHaveBeenCalled();
  });

  it("uses the pool's next exit when HYPERCRAWL_PROXIES is set", async () => {
    const direct = vi.fn(async () => null);
    const viaProxy = vi.fn(async () => "User-agent: *");

    await robotsTextFetchFromEnv(
      { HYPERCRAWL_PROXIES: "http://a.test:1,http://b.test:1" },
      { direct, viaProxy, resolveProxy: () => "http://b.test:1" },
    )("https://site.test/robots.txt");

    expect(viaProxy).toHaveBeenCalledWith("https://site.test/robots.txt", "http://b.test:1");
    expect(direct).not.toHaveBeenCalled();
  });

  it("skips the lookup instead of going direct when the pool has no usable exit", async () => {
    const direct = vi.fn(async () => "User-agent: *\nCrawl-delay: 5");
    const viaProxy = vi.fn(async () => null);
    const env = { HYPERCRAWL_PROXIES: "http://a.test:1" };

    const exhausted = robotsTextFetchFromEnv(env, {
      direct,
      viaProxy,
      resolveProxy: () => {
        throw new Error("No healthy proxy available; configured proxy pool is cooling down");
      },
    });
    const empty = robotsTextFetchFromEnv(env, { direct, viaProxy, resolveProxy: () => undefined });

    expect(await exhausted("https://site.test/robots.txt")).toBeNull();
    expect(await empty("https://site.test/robots.txt")).toBeNull();
    expect(direct).not.toHaveBeenCalled();
    expect(viaProxy).not.toHaveBeenCalled();
  });
});

describe("robotsTextFetchFromEnv: egress policy on the direct GET", () => {
  it("refuses private destinations without dialling", async () => {
    const { EgressDeniedError, setEgressResolver } = await import("./egress.js");
    setEgressResolver(async (host) => {
      if (host === "internal.test") return [{ address: "10.0.0.8", family: 4 }];
      throw new Error("ENOTFOUND");
    });
    try {
      const fetchText = robotsTextFetchFromEnv({});
      await expect(fetchText("http://internal.test/robots.txt")).rejects.toBeInstanceOf(EgressDeniedError);
      await expect(fetchText("http://169.254.169.254/robots.txt")).rejects.toBeInstanceOf(EgressDeniedError);
      // The cache turns a refusal into "no site delay", as for any unreachable robots.txt.
      const cache = new RobotsDelayCache({ fetchText, log: () => {} });
      expect(await cache.delayMs("http://internal.test/page")).toBe(0);
    } finally {
      setEgressResolver(null);
    }
  });
});
