import { describe, it, expect } from "vitest";
import * as cheerio from "cheerio";
import {
  runExtractTool,
  extractPageData,
  healMinConfidence,
  matchUrlPattern,
  rankExtractTools,
  isExtractResultUsable,
} from "./extract.js";
import { computeFingerprint, fingerprintString } from "./heal.js";
import { stampStructure } from "./dom-structure.js";
import type { SelectorsMeta, Template, ToolDef } from "@hypercrawl/shared";

const tool: ToolDef = {
  name: "reddit_extract_posts",
  description: "Extract posts.",
  inputSchema: { type: "object", properties: {}, required: [] },
  _ghost_meta: {
    domain: "www.reddit.com",
    url_pattern: "www.reddit.com/r/{slug}/",
    type: "extract",
    version: 1,
    generated_at: "2026-02-23T00:00:00.000Z",
    selectors: {
      title: {
        primary: { method: "by_context", selector: "h3.title", confidence: 0.9 },
        fallbacks: [{ method: "by_context", selector: "h3", confidence: 0.7 }],
      },
      author: {
        primary: { method: "by_data", selector: "[data-author]", confidence: 0.9 },
        fallbacks: [],
      },
    },
  },
};

const html = `<div><h3 class="title">First Post</h3><h3 class="title">Second</h3>
  <span data-author>alice</span></div>`;

describe("runExtractTool", () => {
  it("extracts matched fields with all values per selector", () => {
    const result = runExtractTool(tool, html);
    expect(result.fields.title).toEqual(["First Post", "Second"]);
    expect(result.fields.author).toEqual(["alice"]);
    expect(result.misses).toEqual([]);
  });
  it("reports misses for fields whose selectors all fail", () => {
    const result = runExtractTool(tool, "<div>empty</div>");
    expect(result.fields).toEqual({});
    expect(result.misses.sort()).toEqual(["author", "title"]);
    expect(result.healed).toEqual({});
  });
});

// Build a fingerprint from the ORIGINAL page where the selector matched, then
// run extraction against a REDESIGNED page where the class changed but the
// element's tag/text/structure are preserved — the heal cascade should recover
// it by fingerprint.
const originalPage = `<html><body><main><h3 class="title">Recovered Title</h3></main></body></html>`;
const $orig = cheerio.load(originalPage);
const origFp = fingerprintString(computeFingerprint($orig, $orig("h3.title").get(0)!));

const healTool: ToolDef = {
  name: "blog_extract_title",
  description: "Extract the post title.",
  inputSchema: { type: "object", properties: {}, required: [] },
  _ghost_meta: {
    domain: "blog.example.com",
    url_pattern: "blog.example.com/{slug}",
    type: "extract",
    version: 1,
    generated_at: "2026-06-17T00:00:00.000Z",
    selectors: {
      title: {
        primary: { method: "by_context", selector: "h3.title", confidence: 0.9, fingerprint: origFp },
        fallbacks: [],
      },
    },
  },
};

describe("runExtractTool self-heal", () => {
  it("recovers a missed selector via the heal cascade and surfaces the healed selector", () => {
    const redesigned = `<html><body><main><h3 class="post-heading">Recovered Title</h3></main></body></html>`;
    const result = runExtractTool(healTool, redesigned);
    expect(result.fields.title).toEqual(["Recovered Title"]);
    expect(result.misses).toEqual([]);
    expect(result.healed.title).toMatchObject({
      selector: "h3.post-heading",
      strategy: "by_fingerprint",
    });
    expect(result.healed.title?.confidence).toBeGreaterThan(0);
  });

  it("records a miss when neither the selector nor the heal cascade can recover the field", () => {
    const noMatch = `<html><body><main><p>only paragraphs here</p></main></body></html>`;
    const result = runExtractTool(healTool, noMatch);
    expect(result.fields.title).toBeUndefined();
    expect(result.misses).toEqual(["title"]);
    expect(result.healed).toEqual({});
  });

  it("treats a heal that recovers no text content as a miss, not a recovery", () => {
    // The h3 exists (so the cascade finds it) but is empty — a recovery with no
    // content is not a real recovery.
    const empty = `<html><body><main><h3 class="post-heading"></h3></main></body></html>`;
    const result = runExtractTool(healTool, empty);
    expect(result.fields.title).toBeUndefined();
    expect(result.misses).toEqual(["title"]);
    expect(result.healed).toEqual({});
  });
});

const nextHtml = `<html><body><main><h1>Listing</h1><p>visible body</p></main>
  <script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"id":42}}}</script>
  </body></html>`;

const staticHtml = `<html><body><main><h1>Plain</h1><p>just text</p></main></body></html>`;

describe("extractPageData", () => {
  it("returns markdown plus embedded data plus frameworks for a Next.js page", () => {
    const result = extractPageData(nextHtml);
    expect(result.markdown).toContain("# Listing");
    expect(result.markdown).toContain("visible body");
    const next = result.embedded.find((r) => r.source === "__NEXT_DATA__");
    expect(next).toBeDefined();
    expect(next?.data).toEqual({ props: { pageProps: { id: 42 } } });
    expect(result.frameworks).toContain("nextjs");
  });

  it("returns markdown with empty embedded and unknown framework for a plain static page", () => {
    const result = extractPageData(staticHtml);
    expect(result.markdown).toContain("# Plain");
    expect(result.embedded).toEqual([]);
    expect(result.frameworks).toEqual(["unknown"]);
  });
});

// ---------------------------------------------------------------------------
// Confidence floor: a redesigned page must produce abstentions, not garbage.

function productTool(selectors: SelectorsMeta["selectors"]): ToolDef {
  return {
    name: "shop_extract_product",
    description: "Extract a product.",
    inputSchema: { type: "object", properties: {}, required: [] },
    _ghost_meta: {
      domain: "shop.test",
      url_pattern: "shop.test/p/{slug}",
      type: "extract",
      version: 1,
      generated_at: "2026-12-01T00:00:00.000Z",
      selectors,
    },
  };
}

const productPage = `<html><body><main>
  <div class="card"><h1 class="name">Blue Widget</h1><span class="price">$19.99</span>
  <span class="sku">SKU 123</span></div></main></body></html>`;

describe("runExtractTool confidence floor", () => {
  it("abstains instead of guessing when only sibling_proximity is available", () => {
    // Legacy template: no fingerprint, no hints. Redesign renamed every class.
    const tool = productTool({
      price: { primary: { method: "by_context", selector: "div.card > span.price", confidence: 0.9 }, fallbacks: [] },
    });
    const redesigned = `<html><body><main><section class="tile"><h1>Blue Widget</h1>
      <span class="badge">New!</span><span class="amount">$19.99</span></section></main></body></html>`;
    const r = runExtractTool(tool, redesigned, { minHealConfidence: 0.7 });
    expect(r.fields.price).toBeUndefined(); // previously ["New!", "$19.99"]-style garbage
    expect(r.misses).toEqual(["price"]);
    expect(r.abstained?.price).toMatchObject({ strategy: "sibling_proximity", reason: "below_confidence_floor" });
    expect(r.healed).toEqual({});
  });

  it("heals confidently when a fingerprint was stored at generation time", () => {
    const $ = cheerio.load(productPage);
    const fp = fingerprintString(computeFingerprint($, $("span.price").get(0)!));
    const tool = productTool({
      price: { primary: { method: "by_context", selector: "div.card > span.price", confidence: 0.9, fingerprint: fp }, fallbacks: [] },
    });
    const redesigned = productPage.replace('class="price"', 'class="cost"');
    const r = runExtractTool(tool, redesigned, { minHealConfidence: 0.7 });
    expect(r.fields.price).toEqual(["$19.99"]);
    expect(r.healed.price?.strategy).toBe("by_fingerprint");
    expect(r.healed.price!.confidence).toBeGreaterThanOrEqual(0.7);
    expect(r.misses).toEqual([]);
  });

  it("heals via the stored textHint", () => {
    const tool = productTool({
      name: { primary: { method: "by_context", selector: "h1.name", confidence: 0.9 }, fallbacks: [], textHint: "Blue Widget" },
    });
    const redesigned = `<html><body><h1>Related</h1><h1 class="title">Blue Widget</h1></body></html>`;
    const r = runExtractTool(tool, redesigned, { minHealConfidence: 0.7 });
    expect(r.fields.name).toEqual(["Blue Widget"]);
    expect(r.healed.name?.strategy).toBe("text_match");
  });

  it("abstains when the text hint is ambiguous on the redesigned page", () => {
    const tool = productTool({
      badge: { primary: { method: "by_context", selector: "span.badge", confidence: 0.9 }, fallbacks: [], textHint: "Sale" },
    });
    const r = runExtractTool(tool, `<div><span>Sale</span><span>Sale</span></div>`, { minHealConfidence: 0.7 });
    expect(r.fields.badge).toBeUndefined();
    expect(r.abstained?.badge?.reason).toBe("below_confidence_floor");
  });

  it("requires a single match for single-value fields even below the default floor", () => {
    const tool = productTool({
      price: { primary: { method: "by_context", selector: "span.price", confidence: 0.9 }, fallbacks: [] },
    });
    // floor 0 accepts sibling_proximity, but the healed selector must still
    // identify exactly one element; buildSelector makes it unique, so the
    // value comes from ONE element, never a concatenation of every span.
    const r = runExtractTool(tool, `<div><span>A</span><span>B</span></div>`, { minHealConfidence: 0 });
    expect(r.fields.price).toEqual(["A"]);
  });

  it("reads the floor from HYPERCRAWL_HEAL_MIN_CONFIDENCE", () => {
    expect(healMinConfidence({})).toBe(0.7);
    expect(healMinConfidence({ HYPERCRAWL_HEAL_MIN_CONFIDENCE: "0.3" })).toBe(0.3);
    expect(healMinConfidence({ HYPERCRAWL_HEAL_MIN_CONFIDENCE: "nope" })).toBe(0.7);
    expect(healMinConfidence({ HYPERCRAWL_HEAL_MIN_CONFIDENCE: "2" })).toBe(0.7);
  });
});

// ---------------------------------------------------------------------------
// Extract-tool routing.

describe("matchUrlPattern", () => {
  it("scores exact, template and non-matches", () => {
    expect(matchUrlPattern("shop.test/p/blue-widget", "https://shop.test/p/blue-widget")).toBe(3);
    expect(matchUrlPattern("shop.test/p/blue-widget", "https://shop.test/p/red-gadget")).toBe(2);
    expect(matchUrlPattern("shop.test/item/123", "https://shop.test/item/98765?x=1")).toBe(2);
    expect(matchUrlPattern("shop.test/o/3f2504e0-4f89-11d3-9a0c-0305e82c3301", "https://shop.test/o/a8098c1a-f86e-11da-bd1a-00112444be1e")).toBe(2);
    expect(matchUrlPattern("www.reddit.com/r/{slug}/", "https://www.reddit.com/r/programming/")).toBe(2);
    expect(matchUrlPattern("shop.test/:cat/*", "https://shop.test/shoes/42")).toBe(2);
    expect(matchUrlPattern("shop.test/docs/**", "https://shop.test/docs/a/b/c")).toBe(2);
  });
  it("rejects literal segment mismatches, different depth and other hosts", () => {
    expect(matchUrlPattern("shop.test/item/123", "https://shop.test/category/123")).toBe(0);
    expect(matchUrlPattern("shop.test/item/123", "https://shop.test/item/123/reviews")).toBe(0);
    expect(matchUrlPattern("shop.test/about", "https://shop.test/careers")).toBe(0);
    expect(matchUrlPattern("other.test/item/1", "https://shop.test/item/1")).toBe(0);
  });
});

function tpl(urlPattern: string, tools: ToolDef[]): Template {
  return {
    domain: "shop.test", url_pattern: urlPattern, template_version: "1.0.0", version: 1, hit_count: 0,
    created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z", tools,
  } as Template;
}
function named(name: string, urlPattern: string): ToolDef {
  const t = productTool({ x: { primary: { method: "by_context", selector: "x", confidence: 1 }, fallbacks: [] } });
  return { ...t, name, _ghost_meta: { ...t._ghost_meta, url_pattern: urlPattern } } as ToolDef;
}

describe("rankExtractTools", () => {
  it("prefers the template whose url_pattern matches the path, then falls back", () => {
    const list = named("list", "shop.test/search");
    const detail = named("detail", "shop.test/item/123");
    const ranked = rankExtractTools([tpl("shop.test/search", [list]), tpl("shop.test/item/123", [detail])], "https://shop.test/item/777");
    expect(ranked.map((t) => t.name)).toEqual(["detail", "list"]);
  });
  it("skips non-extract tools", () => {
    const click = { ...named("click", "shop.test/item/1"), _ghost_meta: { ...named("c", "shop.test/item/1")._ghost_meta, type: "click" } } as ToolDef;
    expect(rankExtractTools([tpl("shop.test/item/1", [click])], "https://shop.test/item/1")).toEqual([]);
  });
});

describe("isExtractResultUsable", () => {
  it("rejects results whose fields mostly fail", () => {
    expect(isExtractResultUsable({ fields: { a: ["1"] }, misses: ["b", "c"], healed: {} })).toBe(false);
    expect(isExtractResultUsable({ fields: { a: ["1"] }, misses: ["b"], healed: {} })).toBe(true);
    expect(isExtractResultUsable({ fields: { a: [] }, misses: [], healed: {} })).toBe(false);
    expect(isExtractResultUsable({ fields: {}, misses: [], healed: {} })).toBe(false);
  });
});

describe("runExtractTool: structure reuse decision (advisory)", () => {
  const pageHtml = (extra = "") =>
    `<body><main id="m"><ul>${"<li><h3 class=\"title\">T</h3><div><span>a</span><span data-author>x</span></div></li>".repeat(2)}</ul>${extra}</main><footer><p>f</p></footer></body>`;
  const stamped = stampStructure(tool, pageHtml());

  it("reports reuse when the structure is unchanged and runs the tool as before", () => {
    const r = runExtractTool(stamped, pageHtml().replace(/>T</g, ">New<"));
    expect(r.structure?.decision).toBe("reuse");
    expect(r.fields.title).toEqual(["New", "New"]);
  });

  it("leaves legacy tools (no stored structure) exactly as before: no structure key", () => {
    const r = runExtractTool(tool, html);
    expect("structure" in r).toBe(false);
    expect(r.fields.title).toEqual(["First Post", "Second"]);
  });

  it("reports regenerate for a rebuilt page; the tool still runs and its fields miss", () => {
    const rebuilt = `<body><div id="app"><table><tbody>${"<tr><td>a</td><td>b</td></tr>".repeat(4)}</tbody></table><form><label>q<input type="text"/></label><button type="submit">Go</button></form></div></body>`;
    const r = runExtractTool(stamped, rebuilt);
    expect(r.structure?.decision).toBe("regenerate");
    expect(r.misses.sort()).toEqual(["author", "title"]);
    expect(isExtractResultUsable(r)).toBe(false);
  });

  it("ignores the stored structure when disabled", () => {
    const r = runExtractTool(stamped, pageHtml(), { structureReuse: false });
    expect("structure" in r).toBe(false);
    expect(r.fields.title).toEqual(["T", "T"]);
  });
});
