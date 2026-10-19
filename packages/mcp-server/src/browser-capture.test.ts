import { describe, it, expect } from "vitest";
import { withSession, buildBrowserCapture, siteNativeProxy } from "./browser-capture.js";

describe("withSession", () => {
  it("substitutes a fresh session id into a {session} template", () => {
    const out = withSession("http://u:p_country-us_session-{session}_lifetime-30m@h:1", () => 0.123456789);
    expect(out).not.toContain("{session}");
    expect(out).toMatch(/_session-[a-z0-9]+_lifetime-30m@/);
  });
  it("leaves a proxy without the placeholder unchanged", () => {
    expect(withSession("http://u:p@h:1")).toBe("http://u:p@h:1");
  });
  it("replaces every occurrence", () => {
    expect(withSession("{session}/{session}", () => 0.5)).not.toContain("{session}");
  });
});

describe("buildBrowserCapture", () => {
  it("is undefined when no native/HYPERCRAWL proxy is configured (inert)", () => {
    expect(buildBrowserCapture({})).toBeUndefined();
  });
  it("is a function when a proxy is configured", () => {
    expect(typeof buildBrowserCapture({ HYPERCRAWL_NATIVE_PROXY: "http://u:p@h:1" })).toBe("function");
    expect(typeof buildBrowserCapture({ HYPERCRAWL_PROXY: "http://u:p@h:1" })).toBe("function");
  });
});

describe("siteNativeProxy (per-site override)", () => {
  const X_PROXY = "http://u:p@residential.example:12321";

  it("uses HYPERCRAWL_NATIVE_PROXY_X_COM for x.com URLs", () => {
    expect(siteNativeProxy({ HYPERCRAWL_NATIVE_PROXY_X_COM: X_PROXY }, "https://x.com/nasa")).toBe(X_PROXY);
  });
  it("strips www. so www.x.com uses the same override", () => {
    expect(siteNativeProxy({ HYPERCRAWL_NATIVE_PROXY_X_COM: X_PROXY }, "https://www.x.com/nasa")).toBe(X_PROXY);
  });
  it("returns undefined for other hosts so they keep the shared native proxy", () => {
    expect(siteNativeProxy({ HYPERCRAWL_NATIVE_PROXY_X_COM: X_PROXY }, "https://www.linkedin.com/company/nasa/")).toBeUndefined();
  });
  it("returns undefined when no override is set", () => {
    expect(siteNativeProxy({ HYPERCRAWL_NATIVE_PROXY: "http://u:p@isp:1" }, "https://x.com/nasa")).toBeUndefined();
  });
  it("throws loudly on a malformed override value", () => {
    expect(() => siteNativeProxy({ HYPERCRAWL_NATIVE_PROXY_X_COM: "not a url" }, "https://x.com/nasa")).toThrow(
      /HYPERCRAWL_NATIVE_PROXY_X_COM must be an http\(s\) proxy URL/,
    );
  });
  it("counts an X-only override as a configured native proxy", () => {
    expect(typeof buildBrowserCapture({ HYPERCRAWL_NATIVE_PROXY_X_COM: X_PROXY })).toBe("function");
  });
});
