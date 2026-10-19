import { describe, it, expect } from "vitest";
import { assignAccountProxy, LoginAttemptLimiter } from "./account-proxy.js";

const A = "http://u:a@10.0.0.1:12323";
const B = "http://u:b@10.0.0.2:12323";
const C = "http://u:c@10.0.0.3:12323";
const env = { HYPERCRAWL_PROXIES: [A, B, C].join(","), HYPERCRAWL_NATIVE_PROXY: A };
const pick = (label: string, existing = [] as Array<{ platform: string; label: string; proxyUrl?: string }>) =>
  assignAccountProxy({ env, tenantId: "local", platform: "x", label, existing });

describe("assignAccountProxy", () => {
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
