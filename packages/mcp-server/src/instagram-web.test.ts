/**
 * Calls made from inside the logged-in page. Instagram is faked at the network:
 * `fetch` and `document.cookie` are stubbed and the page runs the real in-page
 * function, so the request the browser would send is what gets checked.
 */
import { describe, expect, it } from "vitest";
import { fakeInstagramPage } from "./instagram-web.fixtures.js";
import { healthAfter, igFailure, igProblem, igRequest, readViewer } from "./instagram-web.js";

describe("igRequest", () => {
  it("sends Instagram's web headers and the page's CSRF token, from the Instagram origin", async () => {
    const ig = fakeInstagramPage({ "POST /api/v1/x/": () => ({ status: 200, body: { status: "ok" } }) }, "about:blank");
    const res = await igRequest(ig.page, { method: "POST", path: "/api/v1/x/", form: { a: "1" } });
    expect(res).toEqual({ status: 200, json: { status: "ok" } });
    expect(ig.navigations).toEqual(["https://www.instagram.com/"]);
    expect(ig.calls[0]).toMatchObject({ method: "POST", url: "https://www.instagram.com/api/v1/x/", body: "a=1" });
    expect(ig.calls[0]!.headers).toMatchObject({ "X-IG-App-ID": "936619743392459", "X-CSRFToken": "csrf-1" });
  });

  it("returns json null for a body that is not JSON instead of throwing", async () => {
    const ig = fakeInstagramPage({ "GET /api/v1/y/": () => ({ status: 502, text: "<html>bad gateway</html>" }) });
    expect(await igRequest(ig.page, { method: "GET", path: "/api/v1/y/" })).toEqual({ status: 502, json: null });
  });
});

describe("readViewer", () => {
  it("reads the logged-in viewer id and protected self username", async () => {
    const ig = fakeInstagramPage({ "GET /api/v1/accounts/edit/web_form_data/": () => ({ status: 200, body: { form_data: { username: "acme" }, status: "ok" } }) });
    ig.hooks.html = '<script type="application/json">{"define":[["PolarisViewer",[],{"id":"77","data":null},0]]}</script>';
    expect(await readViewer(ig.page)).toEqual({ igUserId: "77", username: "acme" });
  });

  it("answers null when Instagram does not say who is logged in", async () => {
    const ig = fakeInstagramPage({ "GET /api/v1/accounts/edit/web_form_data/": () => ({ status: 401, body: { require_login: true } }) });
    ig.hooks.html = '<script type="application/json">{"define":[["PolarisViewer",[],{"id":"77","data":null},0]]}</script>';
    expect(await readViewer(ig.page)).toBeNull();
  });
});

describe("igProblem", () => {
  const at = (status: number, json: unknown) => igProblem({ status, json });
  it("reads Instagram's rate-limit signals, including a 400 that says please wait", () => {
    expect(at(429, null)).toBe("RATE_LIMITED");
    expect(at(400, { status: "fail", message: "Please wait a few minutes before you try again." })).toBe("RATE_LIMITED");
    expect(at(400, { status: "fail", message: "feedback_required", spam: true })).toBe("RATE_LIMITED");
  });
  it("tells a lost login from a challenge and a checkpoint", () => {
    expect(at(401, null)).toBe("LOGIN_REQUIRED");
    expect(at(200, { require_login: true })).toBe("LOGIN_REQUIRED");
    expect(at(400, { message: "challenge_required", challenge: { url: "x" } })).toBe("CHALLENGE");
    expect(at(400, { message: "checkpoint_required", checkpoint_url: "x" })).toBe("CHECKPOINT");
  });
  it("calls a missing or hidden user TARGET_UNAVAILABLE and an odd answer UNREADABLE, never success", () => {
    expect(at(404, null)).toBe("TARGET_UNAVAILABLE");
    expect(at(400, { status: "fail", message: "Not authorized to view user" })).toBe("TARGET_UNAVAILABLE");
    expect(at(200, { status: "fail" })).toBe("UNREADABLE");
    expect(at(500, null)).toBe("UNREADABLE");
    expect(at(200, { status: "ok" })).toBeNull();
  });
});

describe("healthAfter and igFailure", () => {
  it("cools on a rate limit, logs out on a challenge, and leaves the account healthy for a missing target", () => {
    expect(["RATE_LIMITED", "CHALLENGE", "TARGET_UNAVAILABLE", "UNREADABLE", undefined].map(healthAfter))
      .toEqual(["rate_limited", "login", "ok", "soft", "ok"]);
  });
  it("marks only transient problems retryable", () => {
    expect(igFailure("RATE_LIMITED", 60)).toEqual({ ok: false, code: "RATE_LIMITED", retryable: false, retryAfterSec: 60 });
    expect(igFailure("PROXY_ERROR")).toEqual({ ok: false, code: "PROXY_ERROR", retryable: true });
  });
});
