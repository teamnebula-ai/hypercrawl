import { describe, it, expect } from "vitest";
import { TemplateSchema, ToolDefSchema, SelectorSetSchema } from "./schema.js";

const validSet = {
  primary: { method: "by_data", selector: "shreddit-post", confidence: 0.9 },
  fallbacks: [{ method: "by_context", selector: "article", confidence: 0.8 }],
};

describe("SelectorSetSchema", () => {
  it("accepts a valid selector set", () => {
    expect(SelectorSetSchema.parse(validSet).fallbacks).toHaveLength(1);
  });
  it("rejects confidence > 1", () => {
    const bad = { primary: { method: "by_data", selector: "x", confidence: 2 }, fallbacks: [] };
    expect(() => SelectorSetSchema.parse(bad)).toThrow();
  });
  it("defaults fallbacks to []", () => {
    const set = SelectorSetSchema.parse({ primary: validSet.primary });
    expect(set.fallbacks).toEqual([]);
  });
});

describe("ToolDefSchema", () => {
  it("parses an MCP tool def with _ghost_meta", () => {
    const tool = ToolDefSchema.parse({
      name: "reddit_extract_posts",
      description: "Extract posts.",
      inputSchema: { type: "object", properties: {}, required: [] },
      _ghost_meta: {
        domain: "www.reddit.com",
        url_pattern: "www.reddit.com/r/{slug}/",
        type: "extract",
        version: 1,
        generated_at: "2026-02-23T00:00:00.000Z",
        selectors: { posts: validSet },
      },
    });
    expect(tool._ghost_meta.selectors["posts"]!.primary.selector).toBe("shreddit-post");
  });
});

describe("TemplateSchema", () => {
  it("applies defaults for counters", () => {
    const t = TemplateSchema.parse({
      domain: "www.reddit.com",
      url_pattern: "www.reddit.com/r/{slug}/",
      created_at: "2026-02-23T00:00:00.000Z",
      updated_at: "2026-02-23T00:00:00.000Z",
      tools: [],
    });
    expect(t.hit_count).toBe(0);
    expect(t.version).toBe(1);
    expect(t.template_version).toBe("1.0.0");
  });
});
