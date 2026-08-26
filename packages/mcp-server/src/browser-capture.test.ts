import { describe, it, expect } from "vitest";
import {
  withSession,
  buildBrowserCapture,
  buildBrowserCaptureAll,
  buildBrowserRenderHtml,
  resolveNativeProxy,
} from "./browser-capture.js";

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

describe("the rotation pool also arms native capture", () => {
  // A host configured the documented way, with only HYPERCRAWL_PROXIES, built
  // all three seams as undefined. The account-aware wrappers still presented as
  // functions, so nothing looked unwired; they answered empty in milliseconds
  // without launching a browser, and /v1/instagram/discover reported
  // "instagram profile unavailable" as though Instagram had refused us.
  it("builds every seam from HYPERCRAWL_PROXIES alone", () => {
    const env = { HYPERCRAWL_PROXIES: "http://u:p@a:1,http://u:p@b:2" };
    expect(typeof buildBrowserCapture(env)).toBe("function");
    expect(typeof buildBrowserCaptureAll(env)).toBe("function");
    expect(typeof buildBrowserRenderHtml(env)).toBe("function");
  });

  it("builds every seam from a proxy template", () => {
    const env = {
      HYPERCRAWL_PROXY_TEMPLATE: "http://u:p_session-{session}@h:{n}",
      HYPERCRAWL_PROXY_POOL_SIZE: "3",
    };
    expect(typeof buildBrowserCapture(env)).toBe("function");
  });

  it("stays inert when nothing at all is configured", () => {
    expect(buildBrowserCapture({})).toBeUndefined();
    expect(buildBrowserCaptureAll({})).toBeUndefined();
    expect(buildBrowserRenderHtml({})).toBeUndefined();
  });
});

describe("resolveNativeProxy precedence", () => {
  it("prefers the explicit native override over the pool", () => {
    expect(
      resolveNativeProxy({
        HYPERCRAWL_NATIVE_PROXY: "http://native@h:1",
        HYPERCRAWL_PROXIES: "http://pool@h:2",
      }),
    ).toBe("http://native@h:1");
  });

  it("prefers a single HYPERCRAWL_PROXY over the pool", () => {
    expect(
      resolveNativeProxy({
        HYPERCRAWL_PROXY: "http://single@h:1",
        HYPERCRAWL_PROXIES: "http://pool@h:2",
      }),
    ).toBe("http://single@h:1");
  });

  it("falls back to the pool when neither explicit form is set", () => {
    const got = resolveNativeProxy({ HYPERCRAWL_PROXIES: "http://pool-a@h:1,http://pool-b@h:2" });
    expect(["http://pool-a@h:1", "http://pool-b@h:2"]).toContain(got);
  });

  it("is undefined when nothing is configured", () => {
    expect(resolveNativeProxy({})).toBeUndefined();
  });
});
