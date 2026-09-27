import { describe, it, expect } from "vitest";
import {
  parseProxyUrl,
  nextEnvProxy,
  resolveProxyUrl,
  reportEnvProxyResult,
  __resetEnvProxyPool,
  DEFAULT_PROXY_BYPASS,
} from "./proxy.js";

describe("parseProxyUrl", () => {
  it("splits user:pass@host:port into Playwright's proxy shape", () => {
    expect(parseProxyUrl("http://bob:s3cret@gw.proxy.io:8080")).toEqual({
      server: "http://gw.proxy.io:8080",
      username: "bob",
      password: "s3cret",
      // Every parsed proxy now carries the direct-route list (.gov/.mil) — the vendor
      // answers CONNECT for those hosts with 403, so they must not be proxied.
      bypass: DEFAULT_PROXY_BYPASS,
    });
  });

  it("handles an auth-less socks5 proxy", () => {
    expect(parseProxyUrl("socks5://10.0.0.1:1080")).toEqual({
      server: "socks5://10.0.0.1:1080",
      bypass: DEFAULT_PROXY_BYPASS,
    });
  });

  it("URL-decodes credentials (residential creds often contain reserved chars)", () => {
    const p = parseProxyUrl("http://user%40acme:p%3Ass@host:3128");
    expect(p).toEqual({
      server: "http://host:3128",
      username: "user@acme",
      password: "p:ss",
      bypass: DEFAULT_PROXY_BYPASS,
    });
  });

  it("returns undefined for empty/invalid input", () => {
    expect(parseProxyUrl(undefined)).toBeUndefined();
    expect(parseProxyUrl("")).toBeUndefined();
    expect(parseProxyUrl("not a url")).toBeUndefined();
  });
});

describe("nextEnvProxy", () => {
  it("returns HYPERCRAWL_PROXY when set", () => {
    __resetEnvProxyPool();
    expect(nextEnvProxy({ HYPERCRAWL_PROXY: "http://p:1" })).toBe("http://p:1");
  });

  it("rotates round-robin through HYPERCRAWL_PROXIES", () => {
    __resetEnvProxyPool();
    const env = { HYPERCRAWL_PROXIES: "http://a:1, http://b:1 , http://c:1" };
    expect([nextEnvProxy(env), nextEnvProxy(env), nextEnvProxy(env), nextEnvProxy(env)]).toEqual([
      "http://a:1",
      "http://b:1",
      "http://c:1",
      "http://a:1",
    ]);
  });

  it("returns undefined when no proxy env is configured", () => {
    __resetEnvProxyPool();
    expect(nextEnvProxy({})).toBeUndefined();
  });
});

describe("reportEnvProxyResult", () => {
  it("trips a rotating proxy out of the pool after enough reported failures", () => {
    __resetEnvProxyPool();
    const env = { HYPERCRAWL_PROXIES: "http://a:1,http://b:1" };
    // Build the pool and pin "a" as the first hand-out.
    expect(nextEnvProxy(env)).toBe("http://a:1");
    // Three failures (default threshold) trips "a"; rotation then yields only "b".
    reportEnvProxyResult("http://a:1", false);
    reportEnvProxyResult("http://a:1", false);
    reportEnvProxyResult("http://a:1", false);
    expect([nextEnvProxy(env), nextEnvProxy(env)]).toEqual(["http://b:1", "http://b:1"]);
  });

  it("a reported success clears a partial failure count (never trips)", () => {
    __resetEnvProxyPool();
    const env = { HYPERCRAWL_PROXIES: "http://a:1" };
    expect(nextEnvProxy(env)).toBe("http://a:1");
    reportEnvProxyResult("http://a:1", false);
    reportEnvProxyResult("http://a:1", false);
    reportEnvProxyResult("http://a:1", true); // reset
    reportEnvProxyResult("http://a:1", false);
    reportEnvProxyResult("http://a:1", false);
    // Only two failures since the reset (< threshold 3): still in rotation.
    expect(nextEnvProxy(env)).toBe("http://a:1");
  });

  it("is a no-op when no rotation pool exists (single proxy / no proxy / unknown url)", () => {
    __resetEnvProxyPool();
    // No pool built yet — must not throw.
    expect(() => reportEnvProxyResult("http://x:1", false)).not.toThrow();
    expect(() => reportEnvProxyResult(undefined, true)).not.toThrow();
    // A single HYPERCRAWL_PROXY doesn't build a pool either.
    nextEnvProxy({ HYPERCRAWL_PROXY: "http://single:1" });
    expect(() => reportEnvProxyResult("http://single:1", false)).not.toThrow();
  });
});

describe("resolveProxyUrl", () => {
  it("an explicit proxy wins over the environment", () => {
    __resetEnvProxyPool();
    expect(resolveProxyUrl("http://explicit:1", { HYPERCRAWL_PROXY: "http://env:1" })).toBe("http://explicit:1");
  });

  it("falls back to the environment when no explicit proxy", () => {
    __resetEnvProxyPool();
    expect(resolveProxyUrl(undefined, { HYPERCRAWL_PROXY: "http://env:1" })).toBe("http://env:1");
  });
});
