/**
 * Calls made from inside the logged-in page. Instagram is faked at the network:
 * `fetch` and `document.cookie` are stubbed and the page runs the real in-page
 * function, so the request the browser would send is what gets checked.
 */
import { describe, expect, it } from "vitest";
import { fakeInstagramPage } from "./instagram-web.fixtures.js";
import { igRequest, readViewer } from "./instagram-web.js";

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
  it("reads the logged-in account's id and username from the inbox viewer", async () => {
    const ig = fakeInstagramPage({ "GET /api/v1/direct_v2/inbox/?limit=1": () => ({ status: 200, body: { viewer: { pk: 77, username: "acme" }, status: "ok" } }) });
    expect(await readViewer(ig.page)).toEqual({ igUserId: "77", username: "acme" });
  });

  it("answers null when Instagram does not say who is logged in", async () => {
    const ig = fakeInstagramPage({ "GET /api/v1/direct_v2/inbox/?limit=1": () => ({ status: 401, body: { require_login: true } }) });
    expect(await readViewer(ig.page)).toBeNull();
  });
});
