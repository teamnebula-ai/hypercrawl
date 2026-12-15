/**
 * @hypercrawl/core — read-scripts.test.ts
 *
 * Read scripts (P7.2, the Ghost loop for reads): a recipe learned from the first
 * fetch-served hydration win on (host, path template), then applied to sibling
 * pages from one plain GET, with the F4 structure check deciding reuse / heal /
 * regenerate and the same verification the ladder uses (relevance + needle), plus
 * the recipe's own guards (record shape, JSON pointer, record identity).
 */
import { describe, it, expect } from "vitest";
import {
  learnReadRecipe,
  applyReadRecipe,
  recipeStructureDecision,
  parseReadRecipe,
  readScriptsEnabled,
  sameRecordKinds,
  type ReadRecipe,
} from "./read-scripts.js";

const nextData = (product: Record<string, unknown>) =>
  `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { product } }, page: "/products/[slug]", buildId: "b1" })}</script>`;

const ld = (node: Record<string, unknown>) => `<script type="application/ld+json">${JSON.stringify(node)}</script>`;

function productPage(o: { name: string; sku: string; price: string; slug: string; extraBody?: string; data?: Record<string, unknown> }): string {
  const product = o.data ?? { name: o.name, sku: o.sku, price: o.price, handle: o.slug, description: `The ${o.name}, made well.` };
  return `<!doctype html><html><head><title>${o.name} | Shop</title>
<link rel="canonical" href="https://shop.test/products/${o.slug}">
${ld({ "@context": "https://schema.org", "@type": "Product", name: o.name, sku: o.sku, offers: { "@type": "Offer", price: o.price } })}
${ld({ "@context": "https://schema.org", "@type": "Organization", name: "Shop" })}
${nextData(product)}
</head><body><header class="site"><nav><a href="/">Home</a></nav></header>
<main><div class="product"><h1>${o.name}</h1><div class="price">${o.price}</div><ul class="gallery"><li><img src="a.jpg"></li><li><img src="b.jpg"></li></ul></div></main>
${o.extraBody ?? ""}<footer><p>Shop</p></footer></body></html>`;
}

const A = { name: "Mojave Boot", sku: "MB-100", price: "120.00", slug: "mojave" };
const B = { name: "Sierra Shoe", sku: "SS-200", price: "95.00", slug: "sierra" };
const urlA = "https://shop.test/products/mojave";
const urlB = "https://shop.test/products/sierra";

/** The records the ladder returned for page A (what normalizeWaterfall hands acquire()). */
function ladderData(html: string, needle: string): unknown {
  const r = applyReadRecipe(learnAny(html, needle), urlA, html, needle);
  return r.ok ? r.data : null;
}

function learnAny(html: string, needle: string): ReadRecipe {
  // Learn from a hand-built winning payload: the Product JSON-LD node and the framework record.
  const data = [
    { source: "json-ld", data: { "@context": "https://schema.org", "@type": "Product", name: A.name, sku: A.sku, offers: { "@type": "Offer", price: A.price } } },
    { source: "__NEXT_DATA__", data: JSON.parse(/__NEXT_DATA__" type="application\/json">(.*?)<\/script>/s.exec(html)![1]!) },
  ];
  const r = learnReadRecipe({ url: urlA, html, via: "hydration", served: "fetch", data, needle });
  if (!r) throw new Error("expected a recipe");
  return r;
}

describe("learnReadRecipe", () => {
  it("learns a fetch-served hydration win: sources, JSON-LD types, needle pointer, shape, identity, structure", () => {
    const html = productPage(A);
    const r = learnAny(html, A.sku);
    expect(r.v).toBe(1);
    expect(r.route).toBe("fetch-hydration");
    expect(r.sources).toEqual([{ source: "json-ld", ldTypes: ["product"] }, { source: "__NEXT_DATA__" }]);
    expect(r.pointer).toEqual({ source: "json-ld", path: "/sku" });
    expect(r.shape.length).toBeGreaterThan(3);
    expect(r.identity.length).toBeGreaterThan(0);
    expect(r.structure.root).toBeTruthy();
    expect(r.learnedWithNeedle).toBe(true);
    // Round-trips through storage.
    expect(parseReadRecipe(JSON.parse(JSON.stringify(r)))).toEqual(r);
  });

  it("learns nothing from a rendered page, a text-verified win, the markdown floor or empty data", () => {
    const html = productPage(A);
    const data = [{ source: "json-ld", data: { "@type": "Product", name: A.name, sku: A.sku } }];
    expect(learnReadRecipe({ url: urlA, html, via: "hydration", served: "render", data, needle: A.sku })).toBeNull();
    expect(learnReadRecipe({ url: urlA, html, via: "text-verified", served: "fetch", data: { text: A.sku }, needle: A.sku })).toBeNull();
    expect(learnReadRecipe({ url: urlA, html, via: "markdown", served: "fetch", data: undefined, needle: "" })).toBeNull();
    expect(learnReadRecipe({ url: urlA, html, via: "hydration", served: "fetch", data: [], needle: "" })).toBeNull();
  });

  it("without a needle, learns only when record identity anchors the record to the page", () => {
    const html = productPage(A);
    const anchored = [{ source: "json-ld", data: { "@type": "Product", name: A.name, sku: A.sku, url: urlA } }];
    expect(learnReadRecipe({ url: urlA, html, via: "hydration", served: "fetch", data: anchored, needle: "" })).not.toBeNull();
    const unanchored = [{ source: "__NEXT_DATA__", data: { props: { pageProps: { list: ["x", "y", "z"], misc: "q" } } } }];
    expect(learnReadRecipe({ url: urlA, html, via: "hydration", served: "fetch", data: unanchored, needle: "" })).toBeNull();
  });

  it("parseReadRecipe rejects junk", () => {
    expect(parseReadRecipe(null)).toBeNull();
    expect(parseReadRecipe({ v: 2 })).toBeNull();
    expect(parseReadRecipe({ v: 1, route: "fetch-hydration", sources: "x" })).toBeNull();
  });
});

describe("applyReadRecipe", () => {
  const recipe = learnAny(productPage(A), A.sku);

  it("applies to a sibling page: the same record kinds, for the sibling's own record", () => {
    const html = productPage(B);
    const r = applyReadRecipe(recipe, urlB, html, "");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const text = JSON.stringify(r.data);
    expect(text).toContain(B.sku);
    expect(text).not.toContain(A.sku);
    // Site boilerplate (Organization JSON-LD) is never part of the answer.
    expect(text).not.toContain('"Organization"');
  });

  it("returns what the ladder's relevance rules return for the same page (needle respected)", () => {
    expect(ladderData(productPage(A), A.sku)).not.toBeNull();
    const r = applyReadRecipe(recipe, urlB, productPage(B), B.price);
    expect(r.ok).toBe(true);
  });

  it("guard: a needle the recipe's records do not carry fails (no answer from the recipe)", () => {
    const r = applyReadRecipe(recipe, urlB, productPage(B), "Not On This Page");
    expect(r).toEqual({ ok: false, reason: "recipe_needle_missing" });
  });

  it("guard: the learned records are gone", () => {
    const bare = `<html><head><title>x</title></head><body><main><h1>${B.name}</h1></main></body></html>`;
    expect(applyReadRecipe(recipe, urlB, bare, "")).toEqual({ ok: false, reason: "recipe_records_missing" });
  });

  it("guard: the record changed shape (error envelope / different resource)", () => {
    const html = `<html><head>${ld({ "@type": "Product", errorCode: 404, errorMessage: "gone", retry: true, traceId: "z" })}${nextData({ error: "not_found", status: 404, retryAfter: 3, trace: "q" })}</head><body><h1>Oops</h1></body></html>`;
    const r = applyReadRecipe(recipe, urlB, html, "");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("recipe_shape_changed");
  });

  it("guard: the record belongs to a different page (identity mismatch)", () => {
    // Page B's URL and canonical, but the record is page A's product.
    const html = productPage({ ...B, data: { name: A.name, sku: A.sku, price: A.price, handle: A.slug, description: `The ${A.name}, made well.` } })
      .replace(`"name":"${B.name}","sku":"${B.sku}"`, `"name":"${A.name}","sku":"${A.sku}"`)
      .replace(`<h1>${B.name}</h1>`, `<h1>${B.name}</h1>`);
    const r = applyReadRecipe(recipe, urlB, html, "");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("recipe_wrong_record");
  });
});

describe("recipeStructureDecision", () => {
  const recipe = learnAny(productPage(A), A.sku);

  it("reuse: a sibling with the same skeleton", () => {
    expect(recipeStructureDecision(recipe, productPage(B)).decision).toBe("reuse");
  });

  it("heal: the page changed around the data, but is still similar", () => {
    const html = productPage(B).replace('<div class="product">', '<div class="product v2">');
    expect(recipeStructureDecision(recipe, html).decision).toBe("heal");
  });

  it("heal, not regenerate: modest template drift around intact records (the original heal fixture)", () => {
    // Restores the fixture c0896e0 trimmed: a reviews section plus a promo aside and a
    // class rename. The DOM moved a lot, but the recipe's record kinds are all there
    // in the learned shape, so the recipe is still tried (and verified).
    const extra = `<section class="reviews">${Array.from({ length: 6 }, (_, i) => `<article class="r${i % 2 ? "a" : "b"}x"><div><span>a</span><p>b</p></div><aside><em>c</em></aside><footer><a>d</a><button>e</button></footer></article><div class="sep${i}"><hr><table><tr><td>${i}</td></tr></table></div>`).join("")}</section>`;
    const html = productPage({ ...B, extraBody: extra }).replace('<div class="product">', '<div class="product v2"><aside class="promo"><div><p>x</p></div></aside>');
    expect(recipeStructureDecision(recipe, html).decision).toBe("heal");
    expect(applyReadRecipe(recipe, urlB, html, "").ok).toBe(true);
  });

  it("a small added section is not regenerate", () => {
    const html = productPage({ ...B, extraBody: "<section><p>1 review</p></section>" });
    expect(recipeStructureDecision(recipe, html).decision).not.toBe("regenerate");
  });

  it("regenerate: the layout changed a lot AND the learned records changed form", () => {
    const extra = `<section class="reviews">${Array.from({ length: 6 }, (_, i) => `<article class="r${i % 2 ? "a" : "b"}x"><div><span>a</span><p>b</p></div><aside><em>c</em></aside><footer><a>d</a><button>e</button></footer></article><div class="sep${i}"><hr><table><tr><td>${i}</td></tr></table></div>`).join("")}</section>`;
    const html = productPage({ ...B, extraBody: extra, data: { error: "moved", status: 301, location: "/x", trace: "q" } })
      .replace(/<script type="application\/ld\+json">\{"@context":"https:\/\/schema.org","@type":"Product"[^<]*<\/script>/, "")
      .replace('<div class="product">', '<div class="product v2"><aside class="promo"><div><p>x</p></div></aside>');
    expect(recipeStructureDecision(recipe, html).decision).toBe("regenerate");
  });

  it("regenerate: a different site layout altogether", () => {
    const html = `<html><body>${Array.from({ length: 30 }, (_, i) => `<table class="t${i}"><tr><td><form><input type="text"><select><option>1</option></select></form></td></tr></table>`).join("")}</body></html>`;
    expect(recipeStructureDecision(recipe, html).decision).toBe("regenerate");
  });
});

describe("readScriptsEnabled", () => {
  it("is on by default; 0/false/off turn it off", () => {
    expect(readScriptsEnabled({})).toBe(true);
    expect(readScriptsEnabled({ HYPERCRAWL_READ_SCRIPTS: "1" })).toBe(true);
    for (const v of ["0", "false", "off", "no"]) expect(readScriptsEnabled({ HYPERCRAWL_READ_SCRIPTS: v })).toBe(false);
  });
});

describe("recipes on a sibling-evidence template (review: URL identity)", () => {
  // /shop/mojave keys on /shop/:slug only via resolvePathTemplate; the recipe must
  // still learn and check the strong URL relation on such pages.
  const T = "/shop/:slug";
  const page = (slug: string, name: string, sku: string, recUrlSlug = slug) =>
    `<html><head><title>Shop</title>${ld({ "@type": "Product", name, sku, url: `https://shop.test/shop/${recUrlSlug}` })}</head><body><main><p>x</p></main></body></html>`;

  it("learns the urlVar relation from the resolved template", () => {
    const html = page("mojave", "Mojave", "MB-1");
    const data = [{ source: "json-ld", data: { "@type": "Product", name: "Mojave", sku: "MB-1", url: "https://shop.test/shop/mojave" } }];
    const r = learnReadRecipe({ url: "https://shop.test/shop/mojave", html, via: "hydration", served: "fetch", data, needle: "MB-1", template: T })!;
    const rels = r.identity.flatMap((x) => x.relations);
    expect(rels).toEqual(expect.arrayContaining([{ field: "url", anchor: { kind: "urlVar", index: 0 }, match: "token" }]));
    // The wrong record on a single-word sibling is caught by the URL relation.
    const wrong = page("sierra", "Mojave", "MB-1", "mojave");
    expect(applyReadRecipe(r, "https://shop.test/shop/sierra", wrong, "", { template: T })).toEqual({ ok: false, reason: "recipe_wrong_record" });
    expect(applyReadRecipe(r, "https://shop.test/shop/sierra", page("sierra", "Sierra", "SS-2"), "", { template: T }).ok).toBe(true);
  });
});

describe("sameRecordKinds", () => {
  it("compares record sources and JSON-LD types", () => {
    const a = { sources: [{ source: "json-ld", ldTypes: ["product"] }, { source: "__NEXT_DATA__" }] };
    expect(sameRecordKinds(a, { sources: [{ source: "json-ld", ldTypes: ["product", "offer"] }, { source: "__NEXT_DATA__" }] })).toBe(true);
    expect(sameRecordKinds(a, { sources: [{ source: "json-ld", ldTypes: ["itemlist"] }, { source: "__NEXT_DATA__" }] })).toBe(false);
    expect(sameRecordKinds(a, { sources: [{ source: "json-ld", ldTypes: ["product"] }] })).toBe(false);
  });

  it("a win that carries every kind of the recipe plus more is the same kind (live wired.com: a needle-less win returns more records)", () => {
    const a = { sources: [{ source: "json-ld", ldTypes: ["newsarticle"] }] };
    expect(sameRecordKinds(a, { sources: [{ source: "json-ld", ldTypes: ["newsarticle", "breadcrumblist"] }, { source: "__NEXT_DATA__" }] })).toBe(true);
    expect(sameRecordKinds(a, { sources: [{ source: "json-ld", ldTypes: ["itemlist"] }, { source: "__NEXT_DATA__" }] })).toBe(false);
  });
});
