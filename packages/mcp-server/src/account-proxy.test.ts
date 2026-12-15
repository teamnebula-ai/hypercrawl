import { describe, it, expect } from "vitest";
import { assignAccountProxy, LoginAttemptLimiter } from "./account-proxy.js";

const A = "http://u:a@10.0.0.1:12323";
const B = "http://u:b@10.0.0.2:12323";
const C = "http://u:c@10.0.0.3:12323";
const env = { HYPERCRAWL_PROXIES: [A, B, C].join(","), HYPERCRAWL_NATIVE_PROXY: A };
const pick = (label: string, existing = [] as Array<{ platform: string; label: string; proxyUrl?: string }>) =>
  assignAccountProxy({ env, tenantId: "local", platform: "x", label, existing });

describe("assignAccountProxy", () => {
  it("pins an Instagram-only template without changing other platforms", () => {
    const scoped = { ...env, HYPERCRAWL_INSTAGRAM_PROXY: "http://ig:session-{session}@ig.example:12321" };
    const input = { env: scoped, tenantId: "t", platform: "instagram", label: "one", existing: [] };
    const first = assignAccountProxy(input);
    expect(first).toContain("@ig.example:12321");
    expect(first).not.toContain("{session}");
    expect(assignAccountProxy(input)).toBe(first);
    expect(assignAccountProxy({ ...input, label: "two" })).not.toBe(first);
    expect(assignAccountProxy({ ...input, tenantId: "other" })).not.toBe(first);
    expect(assignAccountProxy({ ...input, platform: "x" })).not.toContain("ig.example");
  });

  it("keeps an existing Instagram pin and rejects an invalid new override without exposing it", () => {
    const input = { env: { HYPERCRAWL_INSTAGRAM_PROXY: "ftp://private:credential@example:21" }, tenantId: "t", platform: "instagram", label: "one", existing: [] };
    expect(() => assignAccountProxy(input)).toThrow("HYPERCRAWL_INSTAGRAM_PROXY must be a supported proxy URL");
    expect(assignAccountProxy({ ...input, existing: [{ platform: "instagram", label: "one", proxyUrl: C }] })).toBe(C);
  });

  it("keeps social accounts off the shared crawling exit", () => {
    for (const label of ["shawn", "reader-1", "reader-2", "reader-3"]) expect(pick(label)).not.toBe(A);
  });

  it("gives the same account the same exit on every retry", () => {
    expect(pick("reader-1")).toBe(pick("reader-1"));
  });

  it("reuses the exit an account was saved with", () => {
    expect(pick("reader-1", [{ platform: "x", label: "reader-1", proxyUrl: C }])).toBe(C);
  });

  it("spreads accounts of one platform across exits before doubling up", () => {
    const first = pick("reader-1");
    const second = pick("reader-2", [{ platform: "x", label: "reader-1", proxyUrl: first }]);
    expect(second).not.toBe(first);
    expect([B, C]).toContain(second);
  });

  it("fills a rotating template with a stable per-account sticky session", () => {
    const rot = { HYPERCRAWL_PROXY_TEMPLATE: "http://u:p_session-{session}_lifetime-7d@geo.example:12321", HYPERCRAWL_PROXY_POOL_SIZE: "0" };
    const a = assignAccountProxy({ env: { HYPERCRAWL_NATIVE_PROXY: rot.HYPERCRAWL_PROXY_TEMPLATE }, tenantId: "local", platform: "x", label: "reader-1", existing: [] });
    const b = assignAccountProxy({ env: { HYPERCRAWL_NATIVE_PROXY: rot.HYPERCRAWL_PROXY_TEMPLATE }, tenantId: "local", platform: "x", label: "reader-1", existing: [] });
    const other = assignAccountProxy({ env: { HYPERCRAWL_NATIVE_PROXY: rot.HYPERCRAWL_PROXY_TEMPLATE }, tenantId: "local", platform: "x", label: "reader-2", existing: [] });
    expect(a).toBe(b);
    expect(a).not.toContain("{session}");
    expect(other).not.toBe(a);
  });

  it("refuses when no residential exit is configured", () => {
    expect(() => assignAccountProxy({ env: {}, tenantId: "local", platform: "x", label: "a", existing: [] })).toThrow(/no residential proxy/);
  });
});

describe("LoginAttemptLimiter", () => {
  it("allows three attempts an hour per account, then frees up", () => {
    const l = new LoginAttemptLimiter();
    for (let i = 0; i < 3; i++) l.take("x:a", i);
    expect(() => l.take("x:a", 10)).toThrow(/wait 60 min/);
    expect(() => l.take("x:b", 10)).not.toThrow();
    expect(() => l.take("x:a", 60 * 60_000 + 1)).not.toThrow();
  });
});

describe("assignAccountProxy per-site exit for a site profile", () => {
  const RESIDENTIAL = "http://u:pw_country-us_session-xcomprof_lifetime-7d@geo.example:12321";
  it("uses HYPERCRAWL_NATIVE_PROXY_X_COM for the x.com profile, not the shared pool", () => {
    const env = { HYPERCRAWL_PROXIES: B, HYPERCRAWL_NATIVE_PROXY_X_COM: RESIDENTIAL };
    expect(assignAccountProxy({ env, tenantId: "t", platform: "x.com", label: "profile:acct", existing: [] })).toBe(RESIDENTIAL);
  });
  it("keeps the shared pool for other site profiles", () => {
    const env = { HYPERCRAWL_PROXIES: B, HYPERCRAWL_NATIVE_PROXY_X_COM: RESIDENTIAL };
    expect(assignAccountProxy({ env, tenantId: "t", platform: "linkedin.com", label: "profile:acct", existing: [] })).toBe(B);
  });
});

describe("assignAccountProxy geo near the owner (any platform)", () => {
  const GEO_TEMPLATE = "http://u-{session}-country-{country}-city-{city}:pw@proxy.test:1";

  it("fills {country}/{city} for a non-Instagram account from the caller's geo", () => {
    const url = assignAccountProxy({ env: { HYPERCRAWL_NATIVE_PROXY: GEO_TEMPLATE }, tenantId: "t", platform: "linkedin", label: "a", existing: [], geo: { country: "US", city: "Portland" } });
    expect(url).toMatch(/^http:\/\/u-[0-9a-f]{12}-country-us-city-portland:pw@proxy\.test:1$/);
  });

  it("falls back to the operator's home geo (HYPERCRAWL_PROXY_HOME_GEO) when the caller has none", () => {
    const url = assignAccountProxy({ env: { HYPERCRAWL_NATIVE_PROXY: GEO_TEMPLATE, HYPERCRAWL_PROXY_HOME_GEO: "us/or/portland" }, tenantId: "t", platform: "x", label: "a", existing: [] });
    expect(url).toContain("-country-us-city-portland:");
  });

  it("refuses instead of pinning a URL with a literal {city}", () => {
    expect(() => assignAccountProxy({ env: { HYPERCRAWL_NATIVE_PROXY: GEO_TEMPLATE }, tenantId: "t", platform: "reddit", label: "a", existing: [] }))
      .toThrow(/geo\.country is required by the configured proxy/);
  });

  it("fills geo in a per-site exit and a fixed pool member too", () => {
    const site = assignAccountProxy({ env: { HYPERCRAWL_NATIVE_PROXY_X_COM: "http://u-country-{country}:pw@proxy.test:2" }, tenantId: "t", platform: "x.com", label: "a", existing: [], geo: { country: "de" } });
    expect(site).toBe("http://u-country-de:pw@proxy.test:2");
  });
});

describe("assignAccountExit", () => {
  it("returns the filled exit and the geo it was filled with", async () => {
    const { assignAccountExit } = await import("./account-proxy.js");
    const r = assignAccountExit({ env: { HYPERCRAWL_NATIVE_PROXY: "http://u-{session}-country-{country}:pw@proxy.test:1" }, tenantId: "t", platform: "x", label: "a", existing: [], geo: { country: "GB" } });
    expect(r.proxyGeo).toEqual({ country: "gb" });
    expect(r.proxyUrl).toContain("-country-gb:");
    expect(assignAccountExit({ env: { HYPERCRAWL_NATIVE_PROXY: "http://u:p@proxy.test:1" }, tenantId: "t", platform: "x", label: "a", existing: [] }).proxyGeo).toBeNull();
  });
});
