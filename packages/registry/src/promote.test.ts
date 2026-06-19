/**
 * Self-repairing registry — PURE promotion logic.
 *
 * These tests need NO Postgres (they exercise the in-memory template transform
 * and the selector classifier), so they run on every host including the
 * Docker-less autoloop box. The DB-bound `Registry.promoteHealedSelector` is
 * covered in store.test.ts against an ephemeral Postgres.
 */

import { describe, it, expect } from "vitest";
import type { Template, Selector } from "@hypercrawl/shared";
import { classifyHealedSelector, promoteSelectorInTemplate } from "./promote.js";

const NOW = "2026-06-19T00:00:00.000Z";

/** A template carrying one selector-based extract tool with a `title` field. */
function selectorTemplate(): Template {
  return {
    domain: "shop.example",
    url_pattern: "shop.example/p/{slug}",
    template_version: "1.0.0",
    version: 1,
    hit_count: 7,
    created_at: "2026-02-23T00:00:00.000Z",
    updated_at: "2026-02-23T00:00:00.000Z",
    tools: [
      {
        name: "shop.example_extract",
        description: "Extract product fields",
        inputSchema: {},
        _ghost_meta: {
          domain: "shop.example",
          url_pattern: "shop.example/p/{slug}",
          type: "extract",
          version: 1,
          generated_at: "2026-02-23T00:00:00.000Z",
          selectors: {
            title: {
              primary: { method: "by_data", selector: ".old-title", confidence: 0.9 },
              fallbacks: [{ method: "by_context", selector: "h1", confidence: 0.4 }],
            },
            price: {
              primary: { method: "by_data", selector: ".price", confidence: 0.9 },
              fallbacks: [],
            },
          },
        },
      },
    ],
  };
}

const healed: Selector = { method: "by_context", selector: "h1.product__name", confidence: 0.6 };

describe("classifyHealedSelector", () => {
  it("classes id and data-attribute hooks as by_data", () => {
    expect(classifyHealedSelector("#main-title")).toBe("by_data");
    expect(classifyHealedSelector('div[data-testid="title"]')).toBe("by_data");
    expect(classifyHealedSelector("a[data-id=\"42\"]")).toBe("by_data");
  });

  it("classes tag/class/aria selectors as by_context", () => {
    expect(classifyHealedSelector("li.item")).toBe("by_context");
    expect(classifyHealedSelector("article")).toBe("by_context");
    expect(classifyHealedSelector('h1[aria-label="Title"]')).toBe("by_context");
  });
});

describe("promoteSelectorInTemplate", () => {
  it("appends the healed selector to the field's fallbacks and bumps version + updated_at", () => {
    const { template, changed } = promoteSelectorInTemplate(selectorTemplate(), "title", healed, NOW);
    expect(changed).toBe(true);
    expect(template.version).toBe(2);
    expect(template.updated_at).toBe(NOW);
    const meta = template.tools[0]!._ghost_meta as { selectors: Record<string, { fallbacks: Selector[] }> };
    const fallbacks = meta.selectors.title!.fallbacks;
    // existing fallback preserved, healed one appended at the end
    expect(fallbacks.map((f) => f.selector)).toEqual(["h1", "h1.product__name"]);
    expect(fallbacks.at(-1)).toEqual(healed);
  });

  it("does NOT mutate the input template (returns a fresh copy)", () => {
    const input = selectorTemplate();
    const before = JSON.stringify(input);
    promoteSelectorInTemplate(input, "title", healed, NOW);
    expect(JSON.stringify(input)).toBe(before);
  });

  it("is idempotent when the selector already equals the primary", () => {
    const same: Selector = { method: "by_data", selector: ".old-title", confidence: 0.5 };
    const { template, changed } = promoteSelectorInTemplate(selectorTemplate(), "title", same, NOW);
    expect(changed).toBe(false);
    expect(template.version).toBe(1);
    expect(template.updated_at).toBe("2026-02-23T00:00:00.000Z");
  });

  it("is idempotent when the selector already exists among the fallbacks", () => {
    const same: Selector = { method: "by_context", selector: "h1", confidence: 0.4 };
    const { changed } = promoteSelectorInTemplate(selectorTemplate(), "title", same, NOW);
    expect(changed).toBe(false);
  });

  it("is a no-op when no tool carries the field", () => {
    const { template, changed } = promoteSelectorInTemplate(selectorTemplate(), "nonexistent", healed, NOW);
    expect(changed).toBe(false);
    expect(template.version).toBe(1);
  });

  it("leaves sibling fields untouched", () => {
    const { template } = promoteSelectorInTemplate(selectorTemplate(), "title", healed, NOW);
    const meta = template.tools[0]!._ghost_meta as { selectors: Record<string, { fallbacks: Selector[] }> };
    expect(meta.selectors.price!.fallbacks).toEqual([]);
  });

  it("ignores non-selector tools (api/hydration meta) without throwing", () => {
    const t = selectorTemplate();
    t.tools.unshift({
      name: "shop.example_api",
      description: "Replay API",
      inputSchema: {},
      _ghost_meta: {
        domain: "shop.example",
        url_pattern: "shop.example/p/{slug}",
        type: "api",
        version: 1,
        generated_at: "2026-02-23T00:00:00.000Z",
        request: { url: "https://shop.example/api", method: "GET", headers: {} },
      },
    });
    const { changed, template } = promoteSelectorInTemplate(t, "title", healed, NOW);
    expect(changed).toBe(true);
    // the api tool is left intact; the selector tool (now index 1) got the fallback
    const meta = template.tools[1]!._ghost_meta as { selectors: Record<string, { fallbacks: Selector[] }> };
    expect(meta.selectors.title!.fallbacks.map((f) => f.selector)).toContain("h1.product__name");
  });
});
