import { describe, expect, it } from "vitest";
import type { Capture } from "./labels.js";
import { BASELINE_PATHS, mapCrawlEnvelope, mapFetchReject, plainFetchState, renderedPathState } from "./baseline.js";

const cap = (html: string, status = 200, extra: Partial<Capture> = {}): Capture => ({
  pageId: "p", url: "https://shop.example.test/item/1", finalUrl: "https://shop.example.test/item/1", status,
  headers: { "content-type": "text/html; charset=utf-8" }, html, view: "plain", ...extra,
});

const PROSE = "The council approved the new ferry timetable on Tuesday after a long consultation with residents and operators. ";
const ARTICLE = `<!doctype html><html><head><title>Ferry timetable approved</title></head><body><main><article><h1>Ferry timetable approved</h1>${Array.from({ length: 8 }, () => `<p>${PROSE.repeat(2)}</p>`).join("")}</article></main></body></html>`;
const CHALLENGE = `<!doctype html><html><head><title>Just a moment...</title></head><body><div id="challenge-running">Checking your browser before accessing the site.</div><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></body></html>`;
const SHELL = `<!doctype html><html><head><title>App</title><script type="module" src="/assets/index-abc.js"></script><script type="module" src="/assets/vendor-def.js"></script></head><body><noscript>You need to enable JavaScript to run this app.</noscript><div id="root"></div></body></html>`;
const EMPTY = `<!doctype html><html><head><title></title></head><body></body></html>`;
const SOFT404 = `<!doctype html><html><head><title>Page not found</title></head><body><h1>Sorry, the page you requested does not exist.</h1><p>Try the home page.</p></body></html>`;

describe("mapping tables", () => {
  it("maps fetch-first reject reasons to page states", () => {
    expect(mapFetchReject("blocked", 200)).toBe("blocked");
    expect(mapFetchReject("auth-wall", 200)).toBe("blocked");
    expect(mapFetchReject("app-shell", 200)).toBe("app_shell");
    expect(mapFetchReject("empty", 200)).toBe("empty");
    expect(mapFetchReject("thin", 200)).toBe("empty");
    expect(mapFetchReject("soft-404", 404)).toBe("error");
    expect(mapFetchReject("status", 403)).toBe("blocked");
    expect(mapFetchReject("status", 429)).toBe("blocked");
    expect(mapFetchReject("status", 500)).toBe("error");
    expect(mapFetchReject("content-type", 200)).toBe("error");
    expect(mapFetchReject("video", 200)).toBe("content");
  });
  it("maps crawl envelopes to page states", () => {
    expect(mapCrawlEnvelope(undefined)).toBe("content");
    expect(mapCrawlEnvelope({ code: "CHALLENGE", retryable: true, error: "" })).toBe("blocked");
    expect(mapCrawlEnvelope({ code: "BLOCKED_403", retryable: false, error: "" })).toBe("blocked");
    expect(mapCrawlEnvelope({ code: "AUTH_WALL", retryable: false, error: "" })).toBe("blocked");
    expect(mapCrawlEnvelope({ code: "APP_SHELL", retryable: false, error: "" })).toBe("app_shell");
    expect(mapCrawlEnvelope({ code: "EMPTY", retryable: false, error: "the body is a soft-404 / document-not-found page" })).toBe("error");
    expect(mapCrawlEnvelope({ code: "EMPTY", retryable: false, error: "no usable content" })).toBe("empty");
    expect(mapCrawlEnvelope({ code: "UNREACHABLE", retryable: true, error: "server-error page" })).toBe("error");
  });
});

describe("plainFetchState (fetch-first judgeFetched)", () => {
  it("classifies typical pages", () => {
    expect(plainFetchState(cap(ARTICLE))).toBe("content");
    expect(plainFetchState(cap(CHALLENGE, 403))).toBe("blocked");
    expect(plainFetchState(cap(CHALLENGE, 200))).toBe("blocked");
    expect(plainFetchState(cap(SHELL))).toBe("app_shell");
    expect(plainFetchState(cap(EMPTY))).toBe("empty");
    expect(plainFetchState(cap(ARTICLE, 404))).toBe("error");
  });
});

describe("renderedPathState (read verb classifyCrawlBody on the rendered body)", () => {
  it("classifies typical pages", () => {
    expect(renderedPathState(cap(ARTICLE, 200, { view: "rendered" }))).toBe("content");
    expect(renderedPathState(cap(CHALLENGE, 200, { view: "rendered" }))).toBe("blocked");
    expect(renderedPathState(cap(SHELL, 200, { view: "rendered" }))).toBe("app_shell");
    expect(renderedPathState(cap(EMPTY, 200, { view: "rendered" }))).toBe("empty");
    expect(renderedPathState(cap(SOFT404, 200, { view: "rendered" }))).toBe("error");
  });
});

describe("read paths carry the HTTP status (Phase 8 F1)", () => {
  const SHORT = `<!doctype html><html><head><title>Shop</title></head><body><h1>Shop</h1><p>${PROSE}</p></body></html>`;
  it("the rendered path refuses a 403 body without a marker phrase", () => {
    expect(renderedPathState(cap(SHORT, 200, { view: "rendered" }))).toBe("content");
    expect(renderedPathState(cap(SHORT, 403, { view: "rendered" }))).toBe("blocked");
  });
  it("a silent vendor challenge on the rendered path is blocked, not empty", () => {
    const silent = `<!doctype html><html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></body></html>`;
    expect(renderedPathState(cap(silent, 403, { view: "rendered" }))).toBe("blocked");
  });
  it("a plain page too thin to serve unrendered takes the page-state verdict, not empty", () => {
    expect(plainFetchState(cap(SHORT))).toBe("content");
  });
});

describe("BASELINE_PATHS", () => {
  it("names each read path with the captures it is judged on", () => {
    expect(Object.keys(BASELINE_PATHS)).toEqual(["plain-fetch", "rendered"]);
    expect(BASELINE_PATHS["plain-fetch"]!.captures).toBe("plain");
    expect(BASELINE_PATHS.rendered!.captures).toBe("final");
  });
});
