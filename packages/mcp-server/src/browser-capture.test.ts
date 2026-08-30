import { describe, it, expect } from "vitest";
import { withSession, buildBrowserCapture } from "./browser-capture.js";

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
