import { describe, it, expect } from "vitest";
import { runExtractTool } from "@hypercrawl/core";
import { generateTemplate, type LlmClient } from "./index.js";
import { looksLikeListField } from "./generate.js";

const PAGE = `<html><body><main>
  <div class="card"><h1 class="name">Blue Widget</h1>
  <span class="price">$19.99</span><span class="stock">In stock</span></div>
  <ul class="reviews"><li class="review">Great</li><li class="review">Meh</li></ul>
</main></body></html>`;

type Sel = { method: "by_context" | "by_data"; selector: string; confidence: number };
const sel = (selector: string, confidence = 0.9): Sel => ({ method: "by_context", selector, confidence });

function toolsPayload(selectors: Record<string, unknown>, name = "shop_extract_product"): string {
  return JSON.stringify({
    tools: [{
      name,
      description: "Extract a product.",
      inputSchema: { type: "object", properties: {}, required: [] },
      _ghost_meta: {
        domain: "shop.test", url_pattern: "shop.test/p/x", type: "extract", version: 1,
        generated_at: "2026-12-01T00:00:00.000Z", selectors,
      },
    }],
  });
}

// Fake LLM: answers the first prompt with `first`, the repair prompt with
// `repair` (if any), and records every prompt it saw.
function scriptedLlm(first: string, repair?: string): LlmClient & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    complete: async (prompt: string) => {
      prompts.push(prompt);
      if (prompts.length === 1) return first;
      if (repair === undefined) throw new Error("unexpected extra LLM call");
      return repair;
    },
  };
}

const URL_ = "https://shop.test/p/blue-widget";

function selectorsOf(t: Awaited<ReturnType<typeof generateTemplate>>, i = 0) {
  const meta = t.tools[i]!._ghost_meta;
  if (!("selectors" in meta)) throw new Error("not a selector tool");
  return meta.selectors;
}

describe("toolgen selector validation", () => {
  it("ships valid selectors without a repair call and stores heal hints", async () => {
    const llm = scriptedLlm(toolsPayload({
      name: { primary: sel("h1.name"), fallbacks: [] },
      price: { primary: sel("span.price"), fallbacks: [sel("span.nope", 0.5)] },
      reviews: { primary: sel("li.review"), fallbacks: [], multiple: true },
    }));
    const t = await generateTemplate({ url: URL_, html: PAGE }, llm);
    expect(llm.prompts).toHaveLength(1);
    const s = selectorsOf(t);
    expect(s.price!.primary.selector).toBe("span.price");
    expect(s.price!.fallbacks).toEqual([]); // span.nope matched nothing: dropped
    expect(s.price!.primary.fingerprint).toMatch(/>main>/);
    expect(s.price!.textHint).toBe("$19.99");
    expect(s.name!.textHint).toBe("Blue Widget");
    expect(s.reviews!.multiple).toBe(true);
    expect(s.reviews!.textHint).toBeUndefined();
  });

  it("promotes a valid fallback when the primary fails", async () => {
    const llm = scriptedLlm(toolsPayload({
      price: { primary: sel("span.cost"), fallbacks: [sel("div.card > span.price", 0.6)] },
    }));
    const t = await generateTemplate({ url: URL_, html: PAGE }, llm);
    expect(llm.prompts).toHaveLength(1);
    expect(selectorsOf(t).price!.primary.selector).toBe("div.card > span.price");
  });

  it("repairs broken and over-broad selectors in one round-trip, listing the failures", async () => {
    const llm = scriptedLlm(
      toolsPayload({
        name: { primary: sel("h1.name"), fallbacks: [] },
        price: { primary: sel("span"), fallbacks: [] }, // over-broad: 2 spans
        stock: { primary: sel(".availability"), fallbacks: [] }, // matches nothing
      }),
      JSON.stringify({
        repairs: [
          { tool: "shop_extract_product", field: "price", primary: sel("span.price"), fallbacks: [] },
          { tool: "shop_extract_product", field: "stock", primary: sel("span.stock"), fallbacks: [] },
        ],
      }),
    );
    const t = await generateTemplate({ url: URL_, html: PAGE }, llm);
    expect(llm.prompts).toHaveLength(2);
    const repairPrompt = llm.prompts[1]!;
    expect(repairPrompt).toContain("shop_extract_product.price: matches 2 elements for a single-value field");
    expect(repairPrompt).toContain("shop_extract_product.stock: matches no element");
    expect(repairPrompt).not.toContain("shop_extract_product.name");
    const s = selectorsOf(t);
    expect(s.price!.primary.selector).toBe("span.price");
    expect(s.stock!.primary.selector).toBe("span.stock");
    expect(s.stock!.textHint).toBe("In stock");
  });

  it("drops fields whose repair still fails, and empty-text matches", async () => {
    const llm = scriptedLlm(
      toolsPayload({
        name: { primary: sel("h1.name"), fallbacks: [] },
        price: { primary: sel("span.missing"), fallbacks: [] },
        empty: { primary: sel("div.empty"), fallbacks: [] },
      }),
      JSON.stringify({ repairs: [{ tool: "shop_extract_product", field: "price", primary: sel("span.still-missing") }] }),
    );
    const t = await generateTemplate({ url: URL_, html: PAGE.replace("</main>", '<div class="empty"> </div></main>') }, llm);
    const s = selectorsOf(t);
    expect(Object.keys(s).sort()).toEqual(["name"]);
  });

  it("drops the repair silently when the repair reply is not JSON", async () => {
    const llm = scriptedLlm(
      toolsPayload({ name: { primary: sel("h1.name"), fallbacks: [] }, price: { primary: sel("b"), fallbacks: [] } }),
      "sorry",
    );
    const t = await generateTemplate({ url: URL_, html: PAGE }, llm);
    expect(Object.keys(selectorsOf(t))).toEqual(["name"]);
  });

  it("throws when nothing generated matches the page even after repair", async () => {
    const llm = scriptedLlm(
      toolsPayload({ price: { primary: sel("span.nope"), fallbacks: [] } }),
      JSON.stringify({ repairs: [] }),
    );
    await expect(generateTemplate({ url: URL_, html: PAGE }, llm)).rejects.toThrow(/no generated selector matched/);
  });

  it("honours a caller field list: prompt names it, missing fields are repaired, extras dropped", async () => {
    const llm = scriptedLlm(
      toolsPayload({
        name: { primary: sel("h1.name"), fallbacks: [] },
        rating: { primary: sel("h1.name"), fallbacks: [] }, // not requested
      }),
      JSON.stringify({ repairs: [{ tool: "shop_extract_product", field: "price", primary: sel("span.price") }] }),
    );
    const t = await generateTemplate({ url: URL_, html: PAGE, fields: ["name", "price"] }, llm);
    expect(llm.prompts[0]).toContain("Extract exactly these fields (use these names as the selector keys): name, price.");
    expect(llm.prompts[1]).toContain("shop_extract_product.price: field missing");
    expect(Object.keys(selectorsOf(t)).sort()).toEqual(["name", "price"]);
  });

  it("generated templates heal after a redesign thanks to the stored fingerprint/textHint", async () => {
    const llm = scriptedLlm(toolsPayload({
      name: { primary: sel("h1.name"), fallbacks: [] },
      price: { primary: sel("div.card > span.price"), fallbacks: [] },
    }));
    const t = await generateTemplate({ url: URL_, html: PAGE }, llm);
    const redesigned = PAGE.replace('class="name"', 'class="title"').replace('class="price"', 'class="amount"');
    const r = runExtractTool(t.tools[0]!, redesigned, { minHealConfidence: 0.7 });
    expect(r.fields.name).toEqual(["Blue Widget"]);
    expect(r.fields.price).toEqual(["$19.99"]);
    expect(Object.keys(r.healed).sort()).toEqual(["name", "price"]);
  });
});


describe("looksLikeListField", () => {
  it("treats plural and list-suffixed names as lists", () => {
    for (const f of ["titles", "prices", "ratings", "items", "product_list", "all_links", "tags"]) {
      expect(looksLikeListField(f)).toBe(true);
    }
  });
  it("keeps singular and -ss/-us/-is names single", () => {
    for (const f of ["price", "title", "address", "status", "news", "analysis", "campus", "sku"]) {
      expect(looksLikeListField(f)).toBe(false);
    }
  });
});
