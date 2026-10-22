import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeInstagramPage } from "./instagram-web.fixtures.js";
import { configureInstagramRequestClock, igProblem, igRequest, InstagramRequestDeferredError, instagramRetryAfterMs, limitInstagramRequestBudget, readViewerResult } from "./instagram-web.js";
import { readFriendships } from "./instagram-friendship-status.js";

afterEach(() => vi.useRealTimers());

describe("Instagram request control", () => {
  it("stops on a refused bootstrap before requesting an API endpoint", async () => {
    const ig = fakeInstagramPage({ "GET /api/v1/test/": () => ({ status: 200, body: { status: "ok" } }) }, "about:blank");
    ig.hooks.navigationStatus = 429;
    const response = await igRequest(ig.page, { method: "GET", path: "/api/v1/test/" });
    expect(igProblem(response)).toBe("RATE_LIMITED");
    expect(ig.calls).toHaveLength(0);
  });

  it("disables page scripts before bootstrapping a native API read", async () => {
    const ig = fakeInstagramPage({ "GET /api/v1/test/": () => ({ status: 200, body: { status: "ok" } }) }, "about:blank");
    ig.hooks.onGoto = () => expect(ig.scripts.at(-1)).toBe(false);
    await igRequest(ig.page, { method: "GET", path: "/api/v1/test/" });
    expect(ig.scripts.at(-1)).toBe(false);
  });

  it("paces the bootstrap and both requests in a relationship batch", async () => {
    const ok = () => ({ status: 200, body: { status: "ok", following: false, followed_by: false } });
    const ig = fakeInstagramPage({ "GET /api/v1/friendships/show/11/": ok, "GET /api/v1/friendships/show/22/": ok }, "about:blank");
    expect(await readFriendships(ig.page, ["11", "22"])).toMatchObject({ ok: true });
    expect(ig.navigations).toHaveLength(1);
    expect(ig.calls).toHaveLength(2);
    expect(ig.sleeps).toEqual([5_000, 5_000]);
    expect(ig.scripts.every(enabled => !enabled)).toBe(true);
  });

  it("blocks every bootstrap subresource while allowing the one explicit API call", async () => {
    const ig = fakeInstagramPage({ "GET /api/v1/test/": () => ({ status: 200, body: { status: "ok" } }) }, "about:blank");
    const resources = ["/image.png", "/style.css", "/font.woff", "/iframe/", "/preload.js", "/favicon.ico", "https://outside.test/api"];
    ig.hooks.subresources = resources;
    expect(await igRequest(ig.page, { method: "GET", path: "/api/v1/test/" })).toMatchObject({ status: 200 });
    expect(ig.blocked).toEqual(resources.map(path => new URL(path, "https://www.instagram.com").href));
    expect(ig.calls).toHaveLength(1);
    expect(ig.navigations).toHaveLength(1);
  });

  it("does not let a subsequent API call continue after an upstream refusal", async () => {
    const ig = fakeInstagramPage({ "GET /api/v1/test/": () => ({ status: 429, body: { status: "fail" }, retryAfter: "172800" }) });
    const first = await igRequest(ig.page, { method: "GET", path: "/api/v1/test/" });
    const second = await igRequest(ig.page, { method: "GET", path: "/api/v1/other/" });
    expect(second).toEqual(first);
    expect(ig.calls).toHaveLength(1);
    expect(instagramRetryAfterMs(ig.page)).toBe(172_800_000);
    expect(ig.bodyReads).toHaveLength(0);
  });

  it("retains known login refusal headers without waiting for its response body", async () => {
    const ig = fakeInstagramPage({ "GET /api/v1/test/": () => ({ status: 401, body: { status: "fail" } }) });
    expect(igProblem(await igRequest(ig.page, { method: "GET", path: "/api/v1/test/" }))).toBe("LOGIN_REQUIRED");
    expect(ig.bodyReads).toHaveLength(0);
  });

  it("preserves Retry-After on a rejected homepage and never calls settings", async () => {
    const ig = fakeInstagramPage({}, "about:blank");
    ig.hooks.navigationStatus = 429;
    ig.hooks.navigationRetryAfter = "172800";
    expect(await readViewerResult(ig.page)).toEqual({ ok: false, code: "RATE_LIMITED" });
    expect(instagramRetryAfterMs(ig.page)).toBe(172_800_000);
    expect(ig.calls).toHaveLength(0);
  });

  it("defers locally before a new request when its bounded time budget is exhausted", async () => {
    const ig = fakeInstagramPage({ "GET /api/v1/test/": () => ({ status: 200, body: { status: "ok" } }) });
    let now = 1_000;
    configureInstagramRequestClock(ig.page, { now: () => now, sleep: async (ms) => { now += ms; } });
    await igRequest(ig.page, { method: "GET", path: "/api/v1/test/" });
    now = 31_000;
    await expect(igRequest(ig.page, { method: "GET", path: "/api/v1/test/" })).rejects.toBeInstanceOf(InstagramRequestDeferredError);
    expect(ig.calls).toHaveLength(1);
  });

  it("passes only the remaining budget to navigation and the in-page fetch", async () => {
    const ig = fakeInstagramPage({ "GET /api/v1/test/": () => ({ status: 200, body: { status: "ok" } }) }, "about:blank");
    limitInstagramRequestBudget(ig.page, 12_000);
    const navigation = vi.spyOn(ig.page, "goto");
    const evaluate = vi.spyOn(ig.page, "evaluate");
    await igRequest(ig.page, { method: "GET", path: "/api/v1/test/" });
    expect(navigation).toHaveBeenCalledWith("https://www.instagram.com/", expect.objectContaining({ timeout: 12_000 }));
    expect(evaluate.mock.calls[0]![1]).toMatchObject({ timeoutMs: 7_000 });
  });

  it("classifies its navigation deadline as local deferral, without a second request", async () => {
    const ig = fakeInstagramPage({}, "about:blank");
    vi.spyOn(ig.page, "goto").mockRejectedValue(Object.assign(new Error("local navigation deadline"), { name: "TimeoutError" }));
    await expect(igRequest(ig.page, { method: "GET", path: "/api/v1/test/" })).rejects.toBeInstanceOf(InstagramRequestDeferredError);
    expect(ig.calls).toHaveLength(0);
    expect(instagramRetryAfterMs(ig.page)).toBe(0);
  });

  it.each([429, 401])("preserves bootstrap refusal %s when its body stalls", async (status) => {
    const ig = fakeInstagramPage({}, "about:blank");
    ig.hooks.navigationStatus = status;
    ig.hooks.navigationRetryAfter = "172800";
    ig.hooks.onGoto = () => { throw Object.assign(new Error("body stalled"), { name: "TimeoutError" }); };
    const result = await igRequest(ig.page, { method: "GET", path: "/api/v1/test/" });
    expect(igProblem(result)).toBe(status === 429 ? "RATE_LIMITED" : "LOGIN_REQUIRED");
    expect(instagramRetryAfterMs(ig.page)).toBe(status === 429 ? 172_800_000 : 0);
    expect(ig.calls).toHaveLength(0);
  });

  it("does not confuse a subresource refusal with a stalled bootstrap", async () => {
    const ig = fakeInstagramPage({}, "about:blank");
    ig.hooks.onGoto = () => {
      ig.emit({}, 429);
      throw Object.assign(new Error("body stalled"), { name: "TimeoutError" });
    };
    await expect(igRequest(ig.page, { method: "GET", path: "/api/v1/test/" })).rejects.toBeInstanceOf(InstagramRequestDeferredError);
    expect(instagramRetryAfterMs(ig.page)).toBe(0);
  });

  it("keeps provider diagnostics free of target identifiers and query/body data", async () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const path = "/api/v1/users/web_profile_info/?username=private_target";
      const ig = fakeInstagramPage({ [`GET ${path}`]: () => ({ status: 429, body: { message: "secret_response" } }) });
      await igRequest(ig.page, { method: "GET", path });
      expect(log).toHaveBeenCalledWith("[instagram-request]", { family: "profile_lookup", method: "GET", status: 429, code: "RATE_LIMITED" });
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/private_target|secret_response|username=/);
    } finally { log.mockRestore(); }
  });
});
