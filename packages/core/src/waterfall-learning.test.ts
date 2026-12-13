/**
 * @hypercrawl/core — waterfall-learning.test.ts
 *
 * Single-pass API learning helpers: which captured request becomes the replay
 * (needle- or data-guided), which headers survive, path-template parameterization
 * of the request, and the waterfall's replayFailed signal for a stale template.
 */
import { describe, it, expect } from "vitest";
import {
  acquireData,
  instantiateReplay,
  learnApiFromCaptured,
  parameterizeReplay,
  replayRelevantHeaders,
  variableSegments,
} from "./waterfall.js";
import type { CapturedResponse } from "./network.js";

function res(over: Partial<CapturedResponse>): CapturedResponse {
  return { url: "https://api.test/x", method: "GET", status: 200, contentType: "application/json", resourceType: "fetch", body: {}, ...over };
}

describe("replayRelevantHeaders", () => {
  it("keeps negotiation and app headers, drops browser plumbing and credentials", () => {
    expect(
      replayRelevantHeaders({
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-Apollo-Operation-Name": "Product",
        "apollographql-client-name": "web",
        "User-Agent": "Mozilla",
        "sec-ch-ua": "x",
        cookie: "sid=1",
        authorization: "Bearer t",
        "x-csrf-token": "abc",
        ":authority": "api.test",
      }),
    ).toEqual({
      accept: "application/json",
      "content-type": "application/json",
      "x-apollo-operation-name": "Product",
      "apollographql-client-name": "web",
    });
  });
});

describe("learnApiFromCaptured", () => {
  const product = res({ url: "https://api.test/v1/products/1", body: { name: "Blue Widget", price: 19.99 } });
  const beacon = res({ url: "https://metrics.test/collect", method: "POST", body: { ok: true, id: "a1b2c3d4e5f6" } });

  it("mirrors method, body and the headers that matter", async () => {
    const gql = res({
      url: "https://shop.test/graphql",
      method: "POST",
      body: { data: { product: { title: "Trail Runner" } } },
      requestBody: '{"variables":{"slug":"trail-runner"}}',
      requestHeaders: { "content-type": "application/json", cookie: "x" },
    });
    expect(await learnApiFromCaptured([gql], "Trail Runner")).toEqual({
      url: "https://shop.test/graphql",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"variables":{"slug":"trail-runner"}}',
    });
  });

  it("without a needle, picks the response that carries the returned data", async () => {
    const req = await learnApiFromCaptured([beacon, product], "", { data: { name: "Blue Widget", price: 19.99 } });
    expect(req?.url).toBe("https://api.test/v1/products/1");
    expect(await learnApiFromCaptured([beacon], "", { data: { name: "Blue Widget" } })).toBeNull();
  });

  it("rejects a needle hit whose payload is not useful (GraphQL errors)", async () => {
    const err = res({ body: { errors: [{ message: "Blue Widget not found" }] } });
    expect(await learnApiFromCaptured([err], "Blue Widget")).toBeNull();
  });
});

describe("parameterizeReplay / instantiateReplay", () => {
  it("binds the page's variable segments into the API url and body", () => {
    expect(variableSegments("https://shop.test/store/12/item/9901")).toEqual(["12", "9901"]);
    const p = parameterizeReplay("https://shop.test/store/12/item/9901", {
      url: "https://api.shop.test/stores/12/items/9901?fields=all",
      method: "GET",
      headers: {},
    });
    expect(p).toEqual({ request: { url: "https://api.shop.test/stores/{{p0}}/items/{{p1}}?fields=all", method: "GET", headers: {} }, generalizable: true });
    expect(instantiateReplay("https://shop.test/store/88/item/9902", p.request)?.url).toBe(
      "https://api.shop.test/stores/88/items/9902?fields=all",
    );
  });

  it("parameterizes a slug inside a POST body without touching longer tokens", () => {
    const p = parameterizeReplay("https://shop.test/products/trail-runner-x", {
      url: "https://shop.test/graphql",
      method: "POST",
      headers: {},
      body: '{"variables":{"slug":"trail-runner-x","other":"trail-runner-xl"}}',
    });
    expect(p.generalizable).toBe(true);
    expect(p.request.body).toBe('{"variables":{"slug":"{{p0}}","other":"trail-runner-xl"}}');
    expect(instantiateReplay("https://shop.test/products/summit-pro-2", p.request)?.body).toBe(
      '{"variables":{"slug":"summit-pro-2","other":"trail-runner-xl"}}',
    );
  });

  it("is NOT generalizable when the request does not carry the page id", () => {
    const p = parameterizeReplay("https://shop.test/products/blue-lamp", {
      url: "https://shop.test/graphql",
      method: "POST",
      headers: {},
      body: '{"variables":{"id":"UHJvZHVjdDox"}}',
    });
    expect(p.generalizable).toBe(false);
  });

  it("a page without variable segments is trivially generalizable; a shape mismatch cannot instantiate", () => {
    expect(parameterizeReplay("https://shop.test/deals", { url: "https://api.test/deals", method: "GET", headers: {} }).generalizable).toBe(true);
    expect(instantiateReplay("https://shop.test/deals", { url: "https://api.test/p/{{p0}}", method: "GET", headers: {} })).toBeNull();
  });
});

describe("acquireData replayFailed", () => {
  it("flags a stale replay template and still runs the browser tiers", async () => {
    const r = await acquireData("https://shop.test/p/1", "", {
      fetchHtml: async () => "<html><body><p>hello</p></body></html>",
      findApiTemplate: () => ({ request: { url: "https://api.test/p/1", method: "GET", headers: {} } }),
      replay: async () => ({ ok: false, status: 404, data: null }),
    });
    expect(r).toMatchObject({ source: "markdown", replayFailed: true });
  });

  it("does not flag a successful replay", async () => {
    const r = await acquireData("https://shop.test/p/1", "", {
      fetchHtml: async () => "",
      findApiTemplate: () => ({ request: { url: "https://api.test/p/1", method: "GET", headers: {} } }),
      replay: async () => ({ ok: true, status: 200, data: { name: "Blue Widget" } }),
    });
    expect(r.source).toBe("api-replay");
    expect(r.replayFailed).toBeUndefined();
  });
});
