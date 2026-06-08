import { describe, it, expect } from "vitest";
import { parseProxyUrl, nextEnvProxy, resolveProxyUrl, __resetEnvProxyPool } from "./proxy.js";

describe("parseProxyUrl", () => {
  it("splits user:pass@host:port into Playwright's proxy shape", () => {
    expect(parseProxyUrl("http://bob:s3cret@gw.proxy.io:8080")).toEqual({
      server: "http://gw.proxy.io:8080",
      username: "bob",
      password: "s3cret",
    });
  });

  it("handles an auth-less socks5 proxy", () => {
    expect(parseProxyUrl("socks5://10.0.0.1:1080")).toEqual({ server: "socks5://10.0.0.1:1080" });
  });

  it("URL-decodes credentials (residential creds often contain reserved chars)", () => {
    const p = parseProxyUrl("http://user%40acme:p%3Ass@host:3128");
    expect(p).toEqual({ server: "http://host:3128", username: "user@acme", password: "p:ss" });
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
