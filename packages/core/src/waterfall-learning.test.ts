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
  pageIdentity,
  recordIdentityFields,
  learnIdentity,
  checkIdentity,
  identityNeedsHtml,
  parseIdentityRelations,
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

describe("record identity", () => {
  const html = (o: { title?: string; h1?: string; canonical?: string; ld?: unknown }) =>
    `<html><head>${o.title ? `<title>${o.title}</title>` : ""}${o.canonical ? `<link rel="canonical" href="${o.canonical}">` : ""}` +
    `${o.ld ? `<script type="application/ld+json">${JSON.stringify(o.ld)}</script>` : ""}</head><body>${o.h1 ? `<h1>${o.h1}</h1>` : ""}</body></html>`;

  it("pageIdentity reads URL vars and query ids for free, and canonical / JSON-LD / title / h1 from HTML", () => {
    expect(pageIdentity("https://s.test/p/123?id=77&x=1")).toEqual({ urlVars: ["123"], query: { id: "77" } });
    const id = pageIdentity("https://s.test/p/123", html({
      title: "Blue &amp; Green Mug | S", h1: "Blue &amp; Green Mug", canonical: "https://s.test/p/123-blue-green-mug",
      ld: { "@graph": [{ "@type": "Organization", url: "https://s.test", name: "S" }, { "@type": "Product", sku: "BG-1", name: "Blue & Green Mug" }] },
    }));
    expect(id).toMatchObject({ title: "Blue & Green Mug | S", h1: ["Blue & Green Mug"], canonicalVars: ["123-blue-green-mug"], ld: { sku: ["BG-1"], name: ["Blue & Green Mug"] } });
    expect(id.ld?.url).toBeUndefined(); // Organization boilerplate skipped
  });

  it("recordIdentityFields walks nested objects but not child-record arrays", () => {
    const f = recordIdentityFields({ data: { post: { slug: "a-b", title: "A B", comments: [{ id: 9 }] } }, tags: ["x"] });
    expect(f.map((x) => [x.path, x.cls])).toEqual([["data.post.slug", "id"], ["data.post.title", "name"]]);
    expect(recordIdentityFields([{ id: 1 }])).toEqual([]);
    expect(recordIdentityFields({ title: ["First match", "second"] })).toEqual([{ path: "title", cls: "name", value: "First match" }]);
  });

  it("learns exact / token / fuzzy relations and checks them on a sibling page", () => {
    const rec = (id: number, name: string) => ({ productId: id, name, link: `https://s.test/p/${id}`, price: 3 });
    const rel = learnIdentity("https://s.test/p/123", html({ title: "Teal Cup" }), rec(123, "Teal Cup"));
    expect(rel).toEqual(expect.arrayContaining([
      { field: "productId", anchor: { kind: "urlVar", index: 0 }, match: "exact" },
      { field: "link", anchor: { kind: "urlVar", index: 0 }, match: "token" },
      { field: "name", anchor: { kind: "title" }, match: "fuzzy" },
    ]));
    expect(checkIdentity(rel, "https://s.test/p/456", null, rec(456, "Red Cup")).verdict).toBe("match"); // strong ids dominate
    expect(checkIdentity(rel, "https://s.test/p/456", null, rec(123, "Teal Cup"))).toMatchObject({ verdict: "mismatch", failed: ["productId", "link"] });
    expect(identityNeedsHtml(rel)).toBe(false);
  });

  it("fuzzy relations decide by majority; slugs compare by words", () => {
    const rel = learnIdentity("https://s.test/lamps/arc-floor-lamp", html({ title: "Arc Floor Lamp | S", h1: "Arc Floor Lamp" }), { title: "Arc Floor Lamp" }, { skipH1: true });
    expect(rel.map((r) => r.anchor.kind).sort()).toEqual(["title", "urlVar"]);
    const page = html({ title: "Orion Desk Lamp | S" });
    expect(checkIdentity(rel, "https://s.test/lamps/orion-desk-lamp", page, { title: "Orion Desk Lamp" }).verdict).toBe("match");
    expect(checkIdentity(rel, "https://s.test/lamps/orion-desk-lamp", page, { title: "Nova Pendant Light" }).verdict).toBe("mismatch");
    // Without the page HTML only the slug relation is checkable.
    expect(checkIdentity(rel, "https://s.test/lamps/orion-desk-lamp", null, { title: "Nova Pendant Light" })).toMatchObject({ verdict: "mismatch", checked: 1 });
  });

  it("no relation / nothing checkable → unknown; ids in another scheme learn nothing", () => {
    expect(learnIdentity("https://s.test/p/5501", null, { uuid: "9f2c-11", price: 3 })).toEqual([]);
    expect(checkIdentity([], "https://s.test/p/1", null, { id: 2 }).verdict).toBe("unknown");
    const rel = learnIdentity("https://s.test/p/12", null, { id: 12 });
    expect(checkIdentity(rel, "https://s.test/p/13", null, { price: 1 }).verdict).toBe("unknown"); // field absent
    expect(learnIdentity("https://s.test/p/7", null, { id: 7 })).toEqual([]); // "7" is not distinctive
  });

  it("only strong HTML-only relations justify a render; relations parse defensively", () => {
    expect(identityNeedsHtml([{ field: "name", anchor: { kind: "title" }, match: "fuzzy" }])).toBe(false);
    expect(identityNeedsHtml([{ field: "sku", anchor: { kind: "ld", key: "sku" }, match: "exact" }])).toBe(true);
    expect(parseIdentityRelations([{ field: "id", anchor: { kind: "urlVar", index: 0 }, match: "exact" }, { field: 1 }, null, "x"])).toHaveLength(1);
    expect(parseIdentityRelations(undefined)).toEqual([]);
  });
});

describe("the resolved capability template drives URL identity (review: sibling-evidence pages)", () => {
  // /shop/mojave keys on /shop/:slug only through sibling evidence (resolvePathTemplate);
  // pathTemplateOf alone keeps "mojave" literal. The resolved template must still
  // expose the slug as a URL variable, as it does for /shop/red-shirt.
  const T = "/shop/:slug";

  it("variableSegments takes the resolved template", () => {
    expect(variableSegments("https://x.test/shop/mojave")).toEqual([]);
    expect(variableSegments("https://x.test/shop/mojave", T)).toEqual(["mojave"]);
    expect(variableSegments("https://x.test/shop/red-shirt", T)).toEqual(["red-shirt"]);
    // A template that does not fit the path is ignored (pathTemplateOf decides).
    expect(variableSegments("https://x.test/docs/mojave", T)).toEqual([]);
    expect(variableSegments("https://x.test/shop/mojave/reviews", T)).toEqual([]);
  });

  it("learnIdentity / checkIdentity anchor a single-word page on its slug", () => {
    const rec = (slug: string, name: string) => ({ name, url: `https://x.test/shop/${slug}` });
    const rel = learnIdentity("https://x.test/shop/mojave", null, rec("mojave", "Mojave"), { template: T });
    expect(rel).toEqual(expect.arrayContaining([{ field: "url", anchor: { kind: "urlVar", index: 0 }, match: "token" }]));
    // The strong URL relation catches a wrong record on another single-word sibling.
    expect(checkIdentity(rel, "https://x.test/shop/sierra", null, rec("mojave", "Mojave"), { template: T }).verdict).toBe("mismatch");
    expect(checkIdentity(rel, "https://x.test/shop/sierra", null, rec("sierra", "Sierra"), { template: T }).verdict).toBe("match");
  });

  it("parameterizeReplay / instantiateReplay bind a single-word slug through the template", () => {
    const p = parameterizeReplay("https://x.test/shop/mojave", { url: "https://api.x.test/items/mojave", method: "GET", headers: {} }, T);
    expect(p).toEqual({ request: { url: "https://api.x.test/items/{{p0}}", method: "GET", headers: {} }, generalizable: true });
    expect(instantiateReplay("https://x.test/shop/sierra", p.request, T)?.url).toBe("https://api.x.test/items/sierra");
  });
});
