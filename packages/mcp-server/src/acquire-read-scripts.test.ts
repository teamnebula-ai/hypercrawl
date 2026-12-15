/**
 * @hypercrawl/mcp-server — acquire-read-scripts.test.ts
 *
 * Read scripts in the data front door (P7.2): the first fetch-served hydration win
 * on (host, path template) stores a recipe; later visits run it first from one
 * plain GET (no waterfall, no browser) when the F4 structure check says reuse,
 * try it and fall back on heal, skip it and relearn on regenerate, and never
 * answer from it without the ladder's verification plus the recipe's own guards.
 */
import { describe, it, expect } from "vitest";
import { acquireData, type AcquireResult } from "@hypercrawl/core";
import { InMemoryCapabilityMemory } from "@hypercrawl/registry";
import { runDataAcquire, type DataAcquireDeps } from "./acquire-tool.js";

const NOW = new Date("2026-12-13T00:00:00.000Z");
const T = "/products/:slug";

const ld = (node: Record<string, unknown>) => `<script type="application/ld+json">${JSON.stringify(node)}</script>`;

interface P { name: string; sku: string; price: string; slug: string }
const A: P = { name: "Mojave Boot", sku: "MB-100", price: "120.00", slug: "mojave" };
const B: P = { name: "Sierra Shoe", sku: "SS-200", price: "95.00", slug: "sierra" };
const C: P = { name: "Tahoe Sandal", sku: "TS-300", price: "60.00", slug: "tahoe" };
const url = (p: P) => `https://shop.test/products/${p.slug}`;

function productPage(p: P, o: { record?: Record<string, unknown>; bodyExtra?: string; productClass?: string } = {}): string {
  const record = o.record ?? { "@context": "https://schema.org", "@type": "Product", name: p.name, sku: p.sku, url: url(p), offers: { "@type": "Offer", price: p.price } };
  return `<!doctype html><html><head><title>${p.name} | Shop</title>
<link rel="canonical" href="${url(p)}">
${ld(record)}
${ld({ "@context": "https://schema.org", "@type": "Organization", name: "Shop" })}
</head><body><header class="site"><nav><a href="/">Home</a></nav></header>
<main><div class="${o.productClass ?? "product"}"><h1>${p.name}</h1><div class="price">${p.price}</div><ul class="gallery"><li><img src="a.jpg"></li><li><img src="b.jpg"></li></ul></div></main>
${o.bodyExtra ?? ""}<footer><p>Shop</p></footer></body></html>`;
}

/** A different layout altogether (still carrying the product as JSON-LD). */
function redesigned(p: P): string {
  return `<html><head>${ld({ "@type": "Product", name: p.name, sku: p.sku, url: url(p), offers: { "@type": "Offer", price: p.price } })}</head><body>${Array.from({ length: 30 }, (_, i) => `<table class="t${i}"><tr><td><form><input type="text"><select><option>1</option></select></form></td></tr></table>`).join("")}<h1>${p.name}</h1></body></html>`;
}

/** A redesign whose product record also changed form (no sku / offers: the learned shape is gone). */
function redesignedNewForm(p: P, gtin: string): string {
  return `<html><head>${ld({ "@type": "Product", title: p.name, gtin13: gtin, brandName: "Shop", image: ["a.jpg"], url: url(p), description: `${p.name} for trails` })}</head><body>${Array.from({ length: 30 }, (_, i) => `<table class="t${i}"><tr><td><form><input type="text"><select><option>1</option></select></form></td></tr></table>`).join("")}<h1>${p.name}</h1></body></html>`;
}

/** A category page under the same template: a product grid, an ItemList record, no Product record. */
function categoryPage(slug: string, title: string): string {
  const items = Array.from({ length: 12 }, (_, i) => ({ "@type": "ListItem", position: i + 1, url: `https://shop.test/products/item-${i}` }));
  return `<!doctype html><html><head><title>${title} | Shop</title>${ld({ "@context": "https://schema.org", "@type": "ItemList", name: title, url: `https://shop.test/products/${slug}`, itemListElement: items })}</head><body><header class="site"><nav><a href="/">Home</a></nav></header><main><h1>${title}</h1><ul class="grid">${items.map((it, i) => `<li><a href="${it.url}"><img src="x${i}.jpg"><span>Item ${i}</span></a></li>`).join("")}</ul></main><footer><p>Shop</p></footer></body></html>`;
}

const EXTRA = `<section class="reviews">${Array.from({ length: 6 }, (_, i) => `<article class="r${i % 2 ? "a" : "b"}x"><div><span>a</span><p>b</p></div><aside><em>c</em></aside><footer><a>d</a><button>e</button></footer></article><div class="sep${i}"><hr><table><tr><td>${i}</td></tr></table></div>`).join("")}</section>`;

/** The real waterfall over a fake site: plain GETs and renders counted. */
function harness(pages: Record<string, string>) {
  const calls = { plain: 0, render: 0, waterfall: 0 };
  const plain = async (u: string): Promise<string | null> => {
    calls.plain++;
    return pages[u] ?? null;
  };
  const deps = (memory: InMemoryCapabilityMemory, u: string, extra: Partial<DataAcquireDeps> = {}): DataAcquireDeps => {
    // One plain GET per URL per acquisition, shared by the recipe and the waterfall.
    const memo = new Map<string, Promise<string | null>>();
    const fetchPlainHtml = (x: string) => {
      let p = memo.get(x);
      if (!p) memo.set(x, (p = plain(x)));
      return p;
    };
    return {
      runWaterfall: (x, needle): Promise<AcquireResult> => {
        calls.waterfall++;
        return acquireData(x, needle, {
          fetchPlain: fetchPlainHtml,
          fetchHtml: async (y) => {
            calls.render++;
            return pages[y] ?? "";
          },
        });
      },
      runSpecialist: async () => null,
      fetchPlainHtml,
      pageHtml: async (x) => (await fetchPlainHtml(x)) ?? null,
      memory: { store: memory, tenantId: "t", domain: "shop.test", pageType: T },
      now: () => NOW,
      readScripts: true,
      ...extra,
    };
    void u;
  };
  return { calls, deps };
}

async function recipeOf(m: InMemoryCapabilityMemory) {
  return (await m.getArtifacts("t", "shop.test", T)).find((a) => a.kind === "recipe");
}

describe("read scripts in runDataAcquire", () => {
  it("visit 1 stores a recipe from a fetch-served hydration win", async () => {
    const m = new InMemoryCapabilityMemory();
    const h = harness({ [url(A)]: productPage(A) });
    const o = await runDataAcquire(url(A), { needle: A.sku }, h.deps(m, url(A)));
    expect(o.blocked).toBe(false);
    expect(o.via).toBe("hydration");
    expect(o.route).toBeUndefined();
    const r = await recipeOf(m);
    expect(r).toMatchObject({ kind: "recipe", tier: 0, demoted: false });
    expect((r!.payload as { route: string }).route).toBe("fetch-hydration");
  });

  it("reuse: a sibling visit is answered by the recipe from one plain GET, with no waterfall and no browser", async () => {
    const m = new InMemoryCapabilityMemory();
    const h = harness({ [url(A)]: productPage(A), [url(B)]: productPage(B) });
    await runDataAcquire(url(A), { needle: A.sku }, h.deps(m, url(A)));
    const before = { ...h.calls };
    const o = await runDataAcquire(url(B), {}, h.deps(m, url(B)));
    expect(o.blocked).toBe(false);
    expect(o.route).toBe("recipe");
    expect(o.via).toBe("hydration");
    expect(o.served).toBe("fetch");
    expect(o.tier).toBe(0);
    expect(o.attempts).toEqual([
      expect.objectContaining({ tier: 0, via: "hydration", ok: true, artifact: { kind: "recipe", ok: true, structure: "reuse" } }),
    ]);
    expect(JSON.stringify(o.data)).toContain(B.sku);
    expect(JSON.stringify(o.data)).not.toContain('"Organization"');
    expect(h.calls.waterfall - before.waterfall).toBe(0);
    expect(h.calls.render - before.render).toBe(0);
    expect(h.calls.plain - before.plain).toBe(1);
    expect(await recipeOf(m)).toMatchObject({ demoted: false, lastVerifyOk: true });
  });

  it("readScripts off: nothing is learned or used", async () => {
    const m = new InMemoryCapabilityMemory();
    const h = harness({ [url(A)]: productPage(A), [url(B)]: productPage(B) });
    await runDataAcquire(url(A), { needle: A.sku }, h.deps(m, url(A), { readScripts: false }));
    expect(await recipeOf(m)).toBeUndefined();
    const o = await runDataAcquire(url(B), {}, h.deps(m, url(B), { readScripts: false }));
    expect(o.route).toBeUndefined();
  });

  it("heal: the recipe is tried on a drifted page; when its verification fails the ladder answers, and a same-kind record that drifted relearns the recipe at once", async () => {
    const m = new InMemoryCapabilityMemory();
    // Visit 2's page drifted (class rename: the structure check says heal) AND the
    // product record changed form (no sku/offers: the learned shape no longer holds),
    // but the ladder still finds it.
    const newRecord = { "@context": "https://schema.org", "@type": "Product", title: B.name, gtin13: "0123456789012", brandName: "Shop", image: ["a.jpg"], url: url(B), description: `${B.name} for trails` };
    const newRecordC = { ...newRecord, title: C.name, gtin13: "0123456789013", url: url(C), description: `${C.name} for trails` };
    const h = harness({
      [url(A)]: productPage(A),
      [url(B)]: productPage(B, { record: newRecord, productClass: "product v2" }),
      [url(C)]: productPage(C, { record: newRecordC, productClass: "product v2" }),
    });
    await runDataAcquire(url(A), { needle: A.sku }, h.deps(m, url(A)));
    const learnedRoot = ((await recipeOf(m))!.payload as { structure: { root: string } }).structure.root;
    const o = await runDataAcquire(url(B), { needle: "0123456789012" }, h.deps(m, url(B)));
    expect(o.blocked).toBe(false);
    expect(o.route).toBeUndefined();
    // The structure decision really was heal (the recipe ran and its verification failed).
    expect(o.attempts[0]).toMatchObject({ tier: 0, ok: false, artifact: { kind: "recipe", ok: false, structure: "heal" } });
    expect(o.attempts[0]!.reason).toMatch(/^recipe_/);
    expect(o.attempts.some((a) => a.tier === 1 && a.ok)).toBe(true);
    // The ladder won from the recipe's own record kind (a Product whose schema drifted):
    // that is the template's records changing, so the recipe is relearned at once
    // (the live repeat-visit run showed waiting for a second miss cost wired / burrow reuse).
    const r = await recipeOf(m);
    expect(r).toMatchObject({ demoted: false, failures: 0 });
    expect((r!.payload as { structure: { root: string } }).structure.root).not.toBe(learnedRoot);
    // ... and the relearned recipe answers the next drifted sibling.
    const o2 = await runDataAcquire(url(C), {}, h.deps(m, url(C)));
    expect(o2.route).toBe("recipe");
    expect(JSON.stringify(o2.data)).toContain("0123456789013");
  });

  it("misses on another record kind (category pages) relearn only after RECIPE_MISS_LIMIT consecutive misses", async () => {
    const m = new InMemoryCapabilityMemory();
    const X = "https://shop.test/products/boots";
    const Y = "https://shop.test/products/sandals";
    const h = harness({ [url(A)]: productPage(A), [X]: categoryPage("boots", "Boots"), [Y]: categoryPage("sandals", "Sandals") });
    await runDataAcquire(url(A), { needle: A.sku }, h.deps(m, url(A)));
    const learned = JSON.stringify((await recipeOf(m))!.payload);
    await runDataAcquire(X, {}, h.deps(m, X));
    expect(await recipeOf(m)).toMatchObject({ demoted: false, failures: 1 });
    expect(JSON.stringify((await recipeOf(m))!.payload)).toBe(learned);
    await runDataAcquire(Y, {}, h.deps(m, Y));
    // Two consecutive misses: the template now serves category pages; relearned from Y.
    const r = await recipeOf(m);
    expect(r).toMatchObject({ demoted: false, failures: 0 });
    expect(JSON.stringify(r!.payload)).not.toBe(learned);
  });

  it("heal answers: modest template drift around intact records is answered by the recipe (the original heal fixture)", async () => {
    const m = new InMemoryCapabilityMemory();
    const h = harness({ [url(A)]: productPage(A), [url(B)]: productPage(B, { bodyExtra: EXTRA, productClass: "product v2" }) });
    await runDataAcquire(url(A), { needle: A.sku }, h.deps(m, url(A)));
    const before = { ...h.calls };
    const o = await runDataAcquire(url(B), {}, h.deps(m, url(B)));
    expect(o.route).toBe("recipe");
    expect(o.attempts).toEqual([expect.objectContaining({ tier: 0, ok: true, artifact: { kind: "recipe", ok: true, structure: "heal" } })]);
    expect(JSON.stringify(o.data)).toContain(B.sku);
    expect(h.calls.waterfall - before.waterfall).toBe(0);
  });

  it("reuse is reported on the attempt", async () => {
    const m = new InMemoryCapabilityMemory();
    const h = harness({ [url(A)]: productPage(A), [url(B)]: productPage(B) });
    await runDataAcquire(url(A), { needle: A.sku }, h.deps(m, url(A)));
    const o = await runDataAcquire(url(B), {}, h.deps(m, url(B)));
    expect(o.attempts[0]).toMatchObject({ artifact: { kind: "recipe", ok: true, structure: "reuse" } });
  });

  it("regenerate: the recipe is skipped (no answer from it) and relearned from the ladder's win on the same record kind", async () => {
    const m = new InMemoryCapabilityMemory();
    const D: P = { name: "Rainier Clog", sku: "RC-400", price: "70.00", slug: "rainier" };
    const h = harness({
      [url(A)]: productPage(A),
      [url(B)]: redesignedNewForm(B, "0123456789012"),
      [url(C)]: redesignedNewForm(C, "0123456789013"),
      [url(D)]: redesignedNewForm(D, "0123456789014"),
    });
    await runDataAcquire(url(A), { needle: A.sku }, h.deps(m, url(A)));
    const before = ((await recipeOf(m))!.payload as { structure: { root: string } }).structure.root;
    const o = await runDataAcquire(url(B), { needle: "0123456789012" }, h.deps(m, url(B)));
    expect(o.blocked).toBe(false);
    expect(o.route).toBeUndefined();
    expect(o.attempts[0]).toMatchObject({ tier: 0, via: "skip", ok: false, reason: "recipe_regenerate" });
    const after = (await recipeOf(m))!;
    expect(after).toMatchObject({ demoted: false, failures: 0 });
    expect((after.payload as { structure: { root: string } }).structure.root).not.toBe(before);
    // The relearned recipe now answers the redesigned siblings.
    for (const [p, gtin] of [[C, "0123456789013"], [D, "0123456789014"]] as const) {
      const o3 = await runDataAcquire(url(p), {}, h.deps(m, url(p)));
      expect(o3.route).toBe("recipe");
      expect(JSON.stringify(o3.data)).toContain(gtin);
    }
  });

  it("a redesign that keeps the records intact is still answered by the recipe (structure heal, fully verified)", async () => {
    const m = new InMemoryCapabilityMemory();
    const h = harness({ [url(A)]: productPage(A), [url(B)]: redesigned(B) });
    await runDataAcquire(url(A), { needle: A.sku }, h.deps(m, url(A)));
    const o = await runDataAcquire(url(B), {}, h.deps(m, url(B)));
    expect(o.route).toBe("recipe");
    expect(o.attempts[0]).toMatchObject({ artifact: { kind: "recipe", ok: true, structure: "heal" } });
    expect(JSON.stringify(o.data)).toContain(B.sku);
  });

  it("no thrash: category pages mixed into a product template never replace the product recipe (review)", async () => {
    const m = new InMemoryCapabilityMemory();
    const D: P = { name: "Rainier Clog", sku: "RC-400", price: "70.00", slug: "rainier" };
    const X = "https://shop.test/products/boots";
    const Y = "https://shop.test/products/sandals";
    const h = harness({
      [url(A)]: productPage(A),
      [X]: categoryPage("boots", "Boots"),
      [url(B)]: productPage(B),
      [Y]: categoryPage("sandals", "Sandals"),
      [url(C)]: productPage(C),
      [url(D)]: productPage(D),
    });
    await runDataAcquire(url(A), { needle: A.sku }, h.deps(m, url(A)));
    const learned = JSON.stringify((await recipeOf(m))!.payload);
    const seq: Array<[string, P | null]> = [[X, null], [url(B), B], [Y, null], [url(C), C], [X, null], [url(D), D]];
    for (const [u, p] of seq) {
      const o = await runDataAcquire(u, {}, h.deps(m, u));
      if (p) {
        expect(o.route).toBe("recipe");
        expect(JSON.stringify(o.data)).toContain(p.sku);
      } else {
        // A category page never gets a recipe answer from the product recipe.
        expect(o.route).toBeUndefined();
      }
    }
    expect(JSON.stringify((await recipeOf(m))!.payload)).toBe(learned);
  });

  it("a sibling-evidence template (/shop/:slug) learns and checks the URL identity relation (review)", async () => {
    const m = new InMemoryCapabilityMemory();
    const ST = "/shop/:slug";
    const su = (slug: string) => `https://shop.test/shop/${slug}`;
    const page = (p: P, recSlug: string) =>
      `<!doctype html><html><head><title>Shop</title>${ld({ "@context": "https://schema.org", "@type": "Product", name: p.name, sku: p.sku, url: su(recSlug), offers: { "@type": "Offer", price: p.price } })}</head><body><main><div class="product"><p>${p.price}</p></div></main></body></html>`;
    const h = harness({ [su("mojave")]: page(A, "mojave"), [su("sierra")]: page(A, "mojave"), [su("tahoe")]: page(C, "tahoe") });
    const d = (u: string): DataAcquireDeps => ({ ...h.deps(m, u), memory: { store: m, tenantId: "t", domain: "shop.test", pageType: ST } });
    await runDataAcquire(su("mojave"), { needle: A.sku }, d(su("mojave")));
    const r = (await m.getArtifacts("t", "shop.test", ST)).find((a) => a.kind === "recipe")!;
    const rels = (r.payload as { identity: Array<{ relations: unknown[] }> }).identity.flatMap((x) => x.relations);
    expect(rels).toEqual(expect.arrayContaining([{ field: "url", anchor: { kind: "urlVar", index: 0 }, match: "token" }]));
    // /shop/sierra carries Mojave's record: the URL relation refuses the recipe answer.
    const wrong = await runDataAcquire(su("sierra"), {}, d(su("sierra")));
    expect(wrong.route).toBeUndefined();
    expect(wrong.attempts[0]).toMatchObject({ tier: 0, ok: false, reason: "recipe_wrong_record" });
    const right = await runDataAcquire(su("tahoe"), {}, d(su("tahoe")));
    expect(right.route).toBe("recipe");
  });

  it("guard: a needle the recipe's records do not carry never gets a recipe answer", async () => {
    const m = new InMemoryCapabilityMemory();
    const h = harness({ [url(A)]: productPage(A), [url(B)]: productPage(B) });
    await runDataAcquire(url(A), { needle: A.sku }, h.deps(m, url(A)));
    const o = await runDataAcquire(url(B), { needle: "Lifetime warranty" }, h.deps(m, url(B)));
    expect(o.route).toBeUndefined();
    expect(o.attempts[0]).toMatchObject({ tier: 0, ok: false, reason: "recipe_needle_missing" });
    // The ladder could not find it either: loud block, not a wrong answer.
    expect(o.blocked).toBe(true);
  });

  it("guard: a record for a different page (identity mismatch) never gets a recipe answer", async () => {
    const m = new InMemoryCapabilityMemory();
    const wrong = productPage(B, { record: { "@context": "https://schema.org", "@type": "Product", name: A.name, sku: A.sku, url: url(A), offers: { "@type": "Offer", price: A.price } } });
    const h = harness({ [url(A)]: productPage(A), [url(B)]: wrong });
    await runDataAcquire(url(A), { needle: A.sku }, h.deps(m, url(A)));
    const o = await runDataAcquire(url(B), {}, h.deps(m, url(B)));
    expect(o.route).toBeUndefined();
    expect(o.attempts[0]).toMatchObject({ tier: 0, ok: false, reason: "recipe_wrong_record", artifact: { kind: "recipe", ok: false } });
  });

  it("a failed plain fetch skips the recipe without demoting it", async () => {
    const m = new InMemoryCapabilityMemory();
    const h = harness({ [url(A)]: productPage(A) });
    await runDataAcquire(url(A), { needle: A.sku }, h.deps(m, url(A)));
    const o = await runDataAcquire(url(B), {}, h.deps(m, url(B)));
    expect(o.attempts[0]).toMatchObject({ tier: 0, via: "skip", reason: "recipe_fetch_failed" });
    expect(await recipeOf(m)).toMatchObject({ demoted: false });
  });
});
