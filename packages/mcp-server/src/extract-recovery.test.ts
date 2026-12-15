import { describe, expect, it, vi } from "vitest";
import type { Template, ToolDef } from "@hypercrawl/shared";
import { detectExtractionDrift, regenerateExtractor } from "./extract-recovery.js";

function tool(titleSelector: string, priceSelector: string): ToolDef {
  return {
    name: "product",
    description: "product",
    inputSchema: {},
    _ghost_meta: {
      type: "extract",
      domain: "shop.test",
      url_pattern: "shop.test/p/1",
      version: 1,
      generated_at: "2026-08-30T00:00:00.000Z",
      selectors: {
        title: { primary: { method: "by_context", selector: titleSelector, confidence: 1 }, fallbacks: [] },
        price: { primary: { method: "by_context", selector: priceSelector, confidence: 1 }, fallbacks: [] },
      },
    },
  };
}

function template(t: ToolDef): Template {
  return {
    domain: "shop.test",
    url_pattern: "shop.test/p/1",
    template_version: "1.0.0",
    version: 1,
    hit_count: 0,
    created_at: "2026-08-30T00:00:00.000Z",
    updated_at: "2026-08-30T00:00:00.000Z",
    tools: [t],
  };
}

describe("extractor regeneration", () => {
  it("measures missing fields against the stored output contract", () => {
    const drift = detectExtractionDrift(tool(".old-title", ".old-price"), {
      fields: { title: ["Widget"] },
      misses: ["price"],
      healed: {},
    });
    expect(drift).toEqual({ expectedFields: ["price", "title"], missingFields: ["price"], score: 0.5 });
  });

  it("promotes a regenerated tool only when it preserves and improves the schema", async () => {
    const current = tool(".old-title", ".old-price");
    const candidate = template(tool(".new-title", ".new-price"));
    const promote = vi.fn(async (_candidate: ToolDef) => undefined);
    const out = await regenerateExtractor({
      url: "https://shop.test/p/1",
      html: '<h1 class="new-title">Widget</h1><span class="new-price">$10</span>',
      currentTemplate: template(current),
      toolName: "product",
      currentResult: { fields: {}, misses: ["title", "price"], healed: {} },
      generate: async () => candidate,
      promote,
    });
    expect(out).toMatchObject({ attempted: true, promoted: true, reason: "promoted" });
    expect(promote).toHaveBeenCalledWith(expect.objectContaining({ name: candidate.tools[0]!.name }));
    // a refreshed tool carries the structure of the page it was refreshed on
    const promoted = promote.mock.calls[0]![0];
    expect((promoted._ghost_meta as { structure?: { v: number } }).structure?.v).toBe(1);
  });

  it("rejects a candidate that drops a stored field", async () => {
    const current = tool(".old-title", ".old-price");
    const changed = template(tool(".new-title", ".new-price"));
    const meta = changed.tools[0]!._ghost_meta;
    if (!("selectors" in meta)) throw new Error("expected selector metadata");
    delete meta.selectors.price;
    const promote = vi.fn(async (_candidate: ToolDef) => undefined);
    const out = await regenerateExtractor({
      url: "https://shop.test/p/1",
      html: '<h1 class="new-title">Widget</h1>',
      currentTemplate: template(current),
      toolName: "product",
      currentResult: { fields: {}, misses: ["title", "price"], healed: {} },
      generate: async () => changed,
      promote,
    });
    expect(out.reason).toBe("schema-changed");
    expect(promote).not.toHaveBeenCalled();
  });

  it("does not regenerate below the drift threshold", async () => {
    const generate = vi.fn(async () => template(tool(".new-title", ".new-price")));
    const out = await regenerateExtractor({
      url: "https://shop.test/p/1",
      html: '<h1 class="old-title">Widget</h1><span class="old-price">$10</span>',
      currentTemplate: template(tool(".old-title", ".old-price")),
      toolName: "product",
      currentResult: { fields: { title: ["Widget"], price: ["$10"] }, misses: [], healed: {} },
      generate,
      promote: vi.fn(),
    });
    expect(out).toMatchObject({ attempted: false, reason: "below-threshold", driftScore: 0 });
    expect(generate).not.toHaveBeenCalled();
  });

  it("regenerates at the exact configured threshold", async () => {
    const generate = vi.fn(async () => template(tool(".new-title", ".new-price")));
    const out = await regenerateExtractor({
      url: "https://shop.test/p/1",
      html: '<h1 class="new-title">Widget</h1><span class="new-price">$10</span>',
      currentTemplate: template(tool(".old-title", ".old-price")),
      toolName: "product",
      currentResult: { fields: { title: ["Widget"] }, misses: ["price"], healed: {} },
      threshold: 0.5,
      generate,
      promote: vi.fn(async () => undefined),
    });
    expect(out.promoted).toBe(true);
    expect(generate).toHaveBeenCalledOnce();
  });

  it("returns no-selector-contract when the requested tool is absent", async () => {
    const generate = vi.fn();
    const out = await regenerateExtractor({
      url: "https://shop.test/p/1",
      html: "",
      currentTemplate: template(tool(".old-title", ".old-price")),
      toolName: "missing",
      currentResult: { fields: {}, misses: [], healed: {} },
      generate,
      promote: vi.fn(),
    });
    expect(out.reason).toBe("no-selector-contract");
    expect(generate).not.toHaveBeenCalled();
  });

  it("rejects a generated template that omits the requested tool", async () => {
    const other = { ...tool(".new-title", ".new-price"), name: "other" };
    const promote = vi.fn();
    const out = await regenerateExtractor({
      url: "https://shop.test/p/1",
      html: '<h1 class="new-title">Widget</h1>',
      currentTemplate: template(tool(".old-title", ".old-price")),
      toolName: "product",
      currentResult: { fields: {}, misses: ["title", "price"], healed: {} },
      generate: async () => template(other),
      promote,
    });
    expect(out.reason).toBe("schema-changed");
    expect(promote).not.toHaveBeenCalled();
  });

  it("rejects a same-schema candidate that does not improve extraction", async () => {
    const promote = vi.fn();
    const out = await regenerateExtractor({
      url: "https://shop.test/p/1",
      html: "<main>no matching selectors</main>",
      currentTemplate: template(tool(".old-title", ".old-price")),
      toolName: "product",
      currentResult: { fields: {}, misses: ["title", "price"], healed: {} },
      generate: async () => template(tool(".new-title", ".new-price")),
      promote,
    });
    expect(out.reason).toBe("not-improved");
    expect(promote).not.toHaveBeenCalled();
  });

  it("rejects a generated tool with a different behavior type", async () => {
    const candidate = tool(".new-title", ".new-price");
    candidate._ghost_meta.type = "click";
    const promote = vi.fn();
    const out = await regenerateExtractor({
      url: "https://shop.test/p/1",
      html: '<h1 class="new-title">Widget</h1><span class="new-price">$10</span>',
      currentTemplate: template(tool(".old-title", ".old-price")),
      toolName: "product",
      currentResult: { fields: {}, misses: ["title", "price"], healed: {} },
      generate: async () => template(candidate),
      promote,
    });

    expect(out.reason).toBe("schema-changed");
    expect(promote).not.toHaveBeenCalled();
  });

  it("does not treat added fields as repairs for broken stored fields", async () => {
    const candidateTool = tool(".missing-new-title", ".missing-new-price");
    const meta = candidateTool._ghost_meta;
    if (!("selectors" in meta)) throw new Error("expected selector metadata");
    meta.selectors.badge = {
      primary: { method: "by_context", selector: ".badge", confidence: 1 },
      fallbacks: [],
    };
    meta.selectors.sku = {
      primary: { method: "by_context", selector: ".sku", confidence: 1 },
      fallbacks: [],
    };
    const promote = vi.fn();
    const out = await regenerateExtractor({
      url: "https://shop.test/p/1",
      html: '<span class="badge">Sale</span><span class="sku">SKU-1</span>',
      currentTemplate: template(tool(".old-title", ".old-price")),
      toolName: "product",
      currentResult: { fields: {}, misses: ["title", "price"], healed: {} },
      generate: async () => template(candidateTool),
      promote,
    });

    expect(out.reason).toBe("schema-changed");
    expect(promote).not.toHaveBeenCalled();
  });

  it("requires an independently fetched page to confirm the repair", async () => {
    const promote = vi.fn();
    const out = await regenerateExtractor({
      url: "https://shop.test/p/1",
      html: '<h1 class="new-title">Widget</h1><span class="new-price">$10</span>',
      currentTemplate: template(tool(".old-title", ".old-price")),
      toolName: "product",
      currentResult: { fields: {}, misses: ["title", "price"], healed: {} },
      generate: async () => template(tool(".new-title", ".new-price")),
      verifyHtml: async () => '<h1 class="old-title">Widget</h1><span class="old-price">$10</span>',
      promote,
    });

    expect(out.reason).toBe("verification-failed");
    expect(promote).not.toHaveBeenCalled();
  });

  it("promotes only the regenerated tool so storage can merge sibling changes atomically", async () => {
    const current = template(tool(".old-title", ".old-price"));
    const sibling = { ...tool(".sibling-title", ".sibling-price"), name: "sibling" };
    current.tools.push(sibling);
    const candidate = template(tool(".new-title", ".new-price"));
    candidate.domain = "untrusted-candidate.test";
    const promote = vi.fn(async (_candidate: ToolDef) => undefined);
    await regenerateExtractor({
      url: "https://shop.test/p/1",
      html: '<h1 class="new-title">Widget</h1><span class="new-price">$10</span>',
      currentTemplate: current,
      toolName: "product",
      currentResult: { fields: {}, misses: ["title", "price"], healed: {} },
      generate: async () => candidate,
      promote,
    });
    expect(promote).toHaveBeenCalledWith(expect.objectContaining({
      name: "product",
      description: "product",
      inputSchema: {},
    }));
  });
});
