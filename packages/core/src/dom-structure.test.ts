import { describe, expect, it } from "vitest";
import {
  structureFingerprint,
  structureDiff,
  reuseDecision,
  REUSE_MIN_SIMILARITY,
  HEAL_MIN_SIMILARITY,
  toolSelectors,
  stampStructure,
  structureReuseEnabled,
} from "./dom-structure.js";
import type { ToolDef } from "@hypercrawl/shared";

// All HTML here is hand-written synthetic markup.

function card(i: number, extra = ""): string {
  return `<li class="card"><a class="card-link" href="/item/${i}"><img src="/i/${i}.png" alt="Item ${i}"/><h3 class="card-title">Title ${i}</h3></a><div class="meta"><span class="price">$${i}.99</span><span class="rating">${i} stars</span></div>${extra}</li>`;
}

function section(name: string, items: number, extra = ""): string {
  return `<section id="${name}" class="block"><h2>${name} heading</h2><ul class="grid">${Array.from({ length: items }, (_, i) => card(i + 1, extra)).join("")}</ul></section>`;
}

function page(opts: { main?: string; footer?: string; banner?: string; head?: string } = {}): string {
  const main = opts.main ?? section("featured", 4);
  const footer =
    opts.footer ??
    `<footer id="site-footer"><nav><ul><li><a href="/a">About</a></li><li><a href="/b">Jobs</a></li><li><a href="/c">Press</a></li><li><a href="/d">Terms</a></li></ul></nav><p class="legal">Copyright</p></footer>`;
  return `<!doctype html><html><head><title>t</title>${opts.head ?? ""}</head><body>${opts.banner ?? ""}<header id="top"><nav><a href="/">Home</a><a href="/x">X</a><a href="/y">Y</a></nav></header><main id="content">${main}</main>${footer}</body></html>`;
}

describe("structureFingerprint", () => {
  it("is deterministic and JSON round-trippable", () => {
    const a = structureFingerprint(page());
    const b = structureFingerprint(page());
    expect(a).toEqual(b);
    expect(JSON.parse(JSON.stringify(a))).toEqual(a);
    expect(a.v).toBe(1);
    expect(a.nodes).toBeGreaterThan(10);
  });

  it("ignores text, attribute values, comments, scripts, styles and head content", () => {
    const base = page();
    const noisy = page({
      head: `<meta name="x" content="y"><script>var a=1</script><style>.a{}</style>`,
    })
      .replace(/Title \d/g, "Totally different words")
      .replace(/\/item\/\d/g, "/other/path")
      .replace("<main", "<!-- note --><script>1</script><style>x{}</style><main");
    expect(structureFingerprint(noisy).root).toBe(structureFingerprint(base).root);
  });

  it("normalises digit and hash-like class tokens and state classes", () => {
    const a = `<div class="css-1a2b3c row-12 active"><p class="sc-aBc123 t">x</p></div>`;
    const b = `<div class="css-9z8y7x row-7"><p class="sc-Zy98Xw t selected">x</p></div>`;
    expect(structureFingerprint(a).root).toBe(structureFingerprint(b).root);
    const c = `<div class="css-1a2b3c row-12 active"><p class="other">x</p></div>`;
    expect(structureFingerprint(c).root).not.toBe(structureFingerprint(a).root);
  });

  it("is insensitive to list length when items share a shape", () => {
    expect(structureFingerprint(page({ main: section("featured", 3) })).root).toBe(
      structureFingerprint(page({ main: section("featured", 9) })).root,
    );
  });

  it("treats inline formatting tags as transparent", () => {
    const a = `<main><p>one <b>two</b> three <em>four</em></p></main>`;
    const b = `<main><p>one two three four</p></main>`;
    expect(structureFingerprint(a).root).toBe(structureFingerprint(b).root);
  });

  it("changes when tags, nesting, ids or roles change", () => {
    const base = structureFingerprint(`<div id="a"><p>x</p></div>`).root;
    expect(structureFingerprint(`<div id="a"><div><p>x</p></div></div>`).root).not.toBe(base);
    expect(structureFingerprint(`<div id="b"><p>x</p></div>`).root).not.toBe(base);
    expect(structureFingerprint(`<div id="a" role="main"><p>x</p></div>`).root).not.toBe(base);
    expect(structureFingerprint(`<div id="a"><span>x</span></div>`).root).not.toBe(base);
  });

  it("copes with empty and malformed input", () => {
    expect(structureFingerprint("").nodes).toBe(0);
    expect(() => structureFingerprint("<div><p>unclosed <b>x")).not.toThrow();
  });

  it("stays fast on a large page", () => {
    const big = page({ main: Array.from({ length: 40 }, (_, i) => section(`s${i}`, 25)).join("") });
    expect(big.length).toBeGreaterThan(200_000);
    structureFingerprint(big); // warm up
    const t = performance.now();
    structureFingerprint(big);
    expect(performance.now() - t).toBeLessThan(150);
  });
});

describe("structureDiff", () => {
  it("is 1 for identical structure and names no changed regions", () => {
    const d = structureDiff(structureFingerprint(page()), structureFingerprint(page().replace(/Title/g, "T")));
    expect(d.similarity).toBe(1);
    expect(d.changedRegions).toEqual([]);
  });

  it("is high and names the region when one area changes", () => {
    const a = structureFingerprint(page());
    const b = structureFingerprint(
      page({
        footer: `<footer id="site-footer"><div class="cols"><div><h4>A</h4><ul><li>1</li></ul></div><div><h4>B</h4><ul><li>2</li></ul></div></div><p class="legal">c</p><form><input type="email"/><button>Go</button></form></footer>`,
      }),
    );
    const d = structureDiff(a, b);
    expect(d.similarity).toBeGreaterThan(0.5);
    expect(d.similarity).toBeLessThan(1);
    expect(d.changedRegions.some((r) => r.includes("footer"))).toBe(true);
    expect(d.changedRegions.some((r) => r.includes("main"))).toBe(false);
  });

  it("is low for unrelated pages", () => {
    const other = `<html><body><div id="app"><table class="t"><tbody>${"<tr><td>a</td><td>b</td><td>c</td></tr>".repeat(5)}</tbody></table><form class="f"><label>a<input type="text"/></label><label>b<select><option>1</option></select></label><button type="submit">Go</button></form></div></body></html>`;
    expect(structureDiff(structureFingerprint(page()), structureFingerprint(other)).similarity).toBeLessThan(0.25);
  });
});

describe("reuseDecision", () => {
  const sels = ["main .card-title", "main .price"];

  it("reuses when only content changed", () => {
    const stored = structureFingerprint(page(), { selectors: sels });
    const now = page().replace(/\$\d\.99/g, "$9.49").replace(/Title/g, "New");
    const d = reuseDecision(stored, now, sels);
    expect(d.decision).toBe("reuse");
    expect(d.similarity).toBe(1);
  });

  it("reuses when other regions changed but the tool's regions did not", () => {
    const stored = structureFingerprint(page(), { selectors: sels });
    const now = page({
      footer: `<footer id="site-footer"><div class="cols"><div><h4>A</h4></div><div><h4>B</h4></div></div><form><input type="email"/><button>Go</button></form></footer>`,
      banner: `<div id="promo" class="banner"><p>Sale <a href="/s">now</a></p><button>x</button></div>`,
    });
    const d = reuseDecision(stored, now, sels);
    expect(d.decision).toBe("reuse");
    expect(d.reason).toBe("tool_regions_unchanged");
    expect(d.similarity).toBeLessThan(1);
    expect(d.changedRegions.length).toBeGreaterThan(0);
  });

  it("heals when a region the tool depends on changed a little", () => {
    const stored = structureFingerprint(page(), { selectors: sels });
    const now = page({ main: section("featured", 4, `<div class="badge"><i class="ico"></i><span>New</span></div>`) });
    const d = reuseDecision(stored, now, sels);
    expect(d.decision).toBe("heal");
  });

  it("regenerates when the page was rebuilt", () => {
    const stored = structureFingerprint(page(), { selectors: sels });
    const rebuilt = `<html><body><div id="app"><table class="t"><tbody>${"<tr><td>a</td><td>b</td></tr>".repeat(5)}</tbody></table><form class="f"><label>a<input type="text"/></label><button type="submit">Go</button></form></div></body></html>`;
    const d = reuseDecision(stored, rebuilt, sels);
    expect(d.decision).toBe("regenerate");
  });

  it("falls back to whole-page similarity without stored dependencies (old records)", () => {
    const stored = structureFingerprint(page()); // no selectors recorded
    expect(reuseDecision(stored, page().replace(/Title/g, "x"), sels).decision).toBe("reuse");
    const footerOnly = page({
      footer: `<footer><div><div><p>a</p><p>b</p></div><ul><li><a>1</a></li><li><b>2</b></li></ul></div></footer>`,
    });
    const d = reuseDecision(stored, footerOnly, sels);
    expect(["heal", "reuse"]).toContain(d.decision);
    expect(d.reason).not.toBe("tool_regions_unchanged");
  });

  it("falls back to whole-page similarity for selectors it never resolved", () => {
    const stored = structureFingerprint(page(), { selectors: [".does-not-exist"] });
    expect(reuseDecision(stored, page(), [".does-not-exist"]).decision).toBe("reuse");
  });

  it("exports ordered thresholds", () => {
    expect(REUSE_MIN_SIMILARITY).toBeGreaterThan(HEAL_MIN_SIMILARITY);
    expect(HEAL_MIN_SIMILARITY).toBeGreaterThan(0);
  });
});

function toolDef(selectors: Record<string, string>): ToolDef {
  return {
    name: "t",
    description: "",
    inputSchema: {},
    _ghost_meta: {
      type: "extract",
      domain: "x.test",
      url_pattern: "x.test/",
      version: 1,
      generated_at: "2026-01-01T00:00:00.000Z",
      selectors: Object.fromEntries(
        Object.entries(selectors).map(([f, sel]) => [f, { primary: { method: "by_context", selector: sel, confidence: 1 }, fallbacks: [] }]),
      ),
    },
  } as ToolDef;
}

describe("tool helpers", () => {
  it("lists primary selectors of selector tools and none for api tools", () => {
    expect(toolSelectors(toolDef({ a: "main .price", b: "h3" }))).toEqual(["main .price", "h3"]);
    const api = { name: "a", description: "", inputSchema: {}, _ghost_meta: { type: "api", domain: "x", url_pattern: "/", version: 1, generated_at: "", request: { url: "u", method: "GET", headers: {} } } } as ToolDef;
    expect(toolSelectors(api)).toEqual([]);
  });

  it("stamps a structure fingerprint with the tool's dependencies, leaving other tool kinds alone", () => {
    const stamped = stampStructure(toolDef({ a: "main .price" }), page());
    const meta = stamped._ghost_meta as { structure?: { deps?: Record<string, unknown> } };
    expect(meta.structure?.deps?.["main .price"]).toBeDefined();
    const api = { name: "a", description: "", inputSchema: {}, _ghost_meta: { type: "api", domain: "x", url_pattern: "/", version: 1, generated_at: "", request: { url: "u", method: "GET", headers: {} } } } as ToolDef;
    expect(stampStructure(api, page())).toBe(api);
  });

  it("is on by default and 0 turns it off", () => {
    expect(structureReuseEnabled({})).toBe(true);
    expect(structureReuseEnabled({ HYPERCRAWL_STRUCTURE_REUSE: "0" })).toBe(false);
    expect(structureReuseEnabled({ HYPERCRAWL_STRUCTURE_REUSE: "1" })).toBe(true);
  });
});
