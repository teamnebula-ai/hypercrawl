import { describe, it, expect } from "vitest";
import { ProxyPool, expandProxyTemplate, envProxyPoolUrls, nextEnvProxy, __resetEnvProxyPool } from "./proxy.js";

describe("ProxyPool", () => {
  it("round-robins through URLs", () => {
    const p = new ProxyPool(["a", "b", "c"]);
    expect([p.next(), p.next(), p.next(), p.next()]).toEqual(["a", "b", "c", "a"]);
  });

  it("trips a URL after failureThreshold failures and skips it", () => {
    const p = new ProxyPool(["a", "b"], { failureThreshold: 2, resetMs: 60_000 });
    p.next(); p.next();
    p.markFailure("a");
    p.markFailure("a");
    expect(p.next()).toBe("b");
    expect(p.next()).toBe("b");
  });

  it("returns undefined when all URLs are tripped", () => {
    const p = new ProxyPool(["a"], { failureThreshold: 1 });
    p.markFailure("a");
    expect(p.next()).toBeUndefined();
  });

  it("auto-resets a tripped URL after resetMs", () => {
    let t = 1_000;
    const p = new ProxyPool(["a"], { failureThreshold: 1, resetMs: 5_000, now: () => t });
    p.markFailure("a");
    expect(p.next()).toBeUndefined();
    t = 7_000;
    expect(p.next()).toBe("a");
  });

  it("markSuccess clears a partial failure count", () => {
    const p = new ProxyPool(["a"], { failureThreshold: 2 });
    p.markFailure("a");
    p.markSuccess("a");
    p.markFailure("a");
    expect(p.next()).toBe("a");
  });

  it("re-trips a cooled-down (half-open) URL immediately on a single failure", () => {
    // A chronically-bad proxy must not get the full failure budget again after
    // every cooldown — once it has been tripped, its post-cooldown probe is on
    // probation: ONE failure re-trips it (half-open semantics), so a dead exit
    // stops being handed out instead of being re-used `threshold` times per window.
    let t = 1_000;
    const p = new ProxyPool(["a", "b"], { failureThreshold: 3, resetMs: 5_000, now: () => t });
    // Trip "a" the normal way (threshold failures).
    p.markFailure("a");
    p.markFailure("a");
    p.markFailure("a");
    expect(p.next()).toBe("b"); // "a" tripped → skipped

    // Cooldown elapses: "a" is handed out again as a half-open probe.
    t = 7_000;
    expect(p.next()).toBe("a");

    // The probe fails — a SINGLE failure must re-trip it immediately, not start
    // a fresh threshold countdown.
    p.markFailure("a");
    expect(p.next()).toBe("b"); // "a" re-tripped, skipped again
    expect(p.next()).toBe("b");
  });

  it("a successful half-open probe closes the breaker (back to full budget)", () => {
    let t = 1_000;
    const p = new ProxyPool(["a"], { failureThreshold: 2, resetMs: 5_000, now: () => t });
    p.markFailure("a");
    p.markFailure("a");
    expect(p.next()).toBeUndefined(); // tripped

    t = 7_000;
    expect(p.next()).toBe("a"); // half-open probe
    p.markSuccess("a"); // probe succeeded → breaker closed, full budget restored

    // It now takes the full threshold again to re-trip (not a single failure).
    p.markFailure("a");
    expect(p.next()).toBe("a"); // one failure < threshold → still served
  });
});

describe("expandProxyTemplate", () => {
  it("expands {session} into a 1-based pool of distinct exits", () => {
    expect(expandProxyTemplate("http://u-US-{session}:p@gw:80", 3)).toEqual([
      "http://u-US-1:p@gw:80",
      "http://u-US-2:p@gw:80",
      "http://u-US-3:p@gw:80",
    ]);
  });

  it("replaces every occurrence so vendors that repeat the session id still get distinct exits", () => {
    expect(expandProxyTemplate("http://u-{session}:p@gw:80/{session}", 2)).toEqual([
      "http://u-1:p@gw:80/1",
      "http://u-2:p@gw:80/2",
    ]);
  });

  it("refuses a template with no {session} rather than minting N identical exits", () => {
    // A pool of duplicates looks like rotation but shares one IP, so it burns as a unit —
    // failing closed surfaces the misconfiguration instead of silently degrading.
    expect(expandProxyTemplate("http://u:p@gw:80", 5)).toEqual([]);
  });

  it("returns [] for empty/undefined templates and non-positive sizes", () => {
    expect(expandProxyTemplate(undefined, 3)).toEqual([]);
    expect(expandProxyTemplate("   ", 3)).toEqual([]);
    expect(expandProxyTemplate("http://u-{session}@gw:80", 0)).toEqual([]);
    expect(expandProxyTemplate("http://u-{session}@gw:80", -2)).toEqual([]);
  });
});

describe("envProxyPoolUrls", () => {
  it("prefers an explicit HYPERCRAWL_PROXIES list over a template", () => {
    const env = {
      HYPERCRAWL_PROXIES: "http://a:1, http://b:2",
      HYPERCRAWL_PROXY_TEMPLATE: "http://t-{session}@gw:80",
      HYPERCRAWL_PROXY_POOL_SIZE: "9",
    } as NodeJS.ProcessEnv;
    expect(envProxyPoolUrls(env)).toEqual(["http://a:1", "http://b:2"]);
  });

  it("falls back to the template, defaulting the pool size to 10", () => {
    const env = { HYPERCRAWL_PROXY_TEMPLATE: "http://t-{session}@gw:80" } as NodeJS.ProcessEnv;
    expect(envProxyPoolUrls(env)).toHaveLength(10);
  });

  it("returns [] when neither is configured", () => {
    expect(envProxyPoolUrls({} as NodeJS.ProcessEnv)).toEqual([]);
  });
});

describe("nextEnvProxy with a template pool", () => {
  it("round-robins across the expanded exits", () => {
    __resetEnvProxyPool();
    const env = {
      HYPERCRAWL_PROXY_TEMPLATE: "http://u-{session}:p@gw:80",
      HYPERCRAWL_PROXY_POOL_SIZE: "3",
    } as NodeJS.ProcessEnv;
    expect([nextEnvProxy(env), nextEnvProxy(env), nextEnvProxy(env), nextEnvProxy(env)]).toEqual([
      "http://u-1:p@gw:80",
      "http://u-2:p@gw:80",
      "http://u-3:p@gw:80",
      "http://u-1:p@gw:80",
    ]);
    __resetEnvProxyPool();
  });

  it("still lets a single HYPERCRAWL_PROXY win over a template pool", () => {
    __resetEnvProxyPool();
    const env = {
      HYPERCRAWL_PROXY: "http://only:9",
      HYPERCRAWL_PROXY_TEMPLATE: "http://u-{session}:p@gw:80",
    } as NodeJS.ProcessEnv;
    expect(nextEnvProxy(env)).toBe("http://only:9");
    __resetEnvProxyPool();
  });
});
