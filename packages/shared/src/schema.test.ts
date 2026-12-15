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
  it("keeps optional heal hints and leaves them absent on legacy sets", () => {
    const legacy = SelectorSetSchema.parse(validSet);
    expect(legacy.textHint).toBeUndefined();
    expect(legacy.multiple).toBeUndefined();
    const set = SelectorSetSchema.parse({
      ...validSet,
      primary: { ...validSet.primary, fingerprint: "main/div/span>abcd1234>main>0" },
      textHint: "$19.99",
      ariaHint: "Price",
      multiple: false,
    });
    expect(set).toMatchObject({ textHint: "$19.99", ariaHint: "Price", multiple: false });
    expect(set.primary.fingerprint).toBe("main/div/span>abcd1234>main>0");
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
    if (!("selectors" in tool._ghost_meta)) throw new Error("expected selectors meta");
    expect(tool._ghost_meta.selectors["posts"]!.primary.selector).toBe("shreddit-post");
  });
});

describe("ToolDefSchema (api + hydration ghost meta)", () => {
  it("parses an api tool def with a captured request", () => {
    const tool = ToolDefSchema.parse({
      name: "reddit_api_posts",
      description: "Replay the posts API.",
      inputSchema: { type: "object", properties: {}, required: [] },
      _ghost_meta: {
        domain: "www.reddit.com",
        url_pattern: "www.reddit.com/svc/shreddit/{slug}",
        type: "api",
        version: 1,
        generated_at: "2026-02-23T00:00:00.000Z",
        request: {
          url: "https://www.reddit.com/svc/shreddit/r/foo",
          method: "GET",
          headers: { Accept: "application/json" },
        },
      },
    });
    if (!("request" in tool._ghost_meta)) throw new Error("expected api meta");
    expect(tool._ghost_meta.request.method).toBe("GET");
  });

  it("parses a hydration tool def with source + path", () => {
    const tool = ToolDefSchema.parse({
      name: "reddit_hydration_posts",
      description: "Lift posts from embedded JSON.",
      inputSchema: { type: "object", properties: {}, required: [] },
      _ghost_meta: {
        domain: "www.reddit.com",
        url_pattern: "www.reddit.com/r/{slug}/",
        type: "hydration",
        version: 1,
        generated_at: "2026-02-23T00:00:00.000Z",
        source: "__NEXT_DATA__",
        path: ["props", "pageProps", "posts"],
      },
    });
    if (!("source" in tool._ghost_meta)) throw new Error("expected hydration meta");
    expect(tool._ghost_meta.source).toBe("__NEXT_DATA__");
  });

  it("rejects an api meta missing its request", () => {
    expect(() =>
      ToolDefSchema.parse({
        name: "bad_api",
        description: "x",
        inputSchema: {},
        _ghost_meta: {
          domain: "d",
          url_pattern: "p",
          type: "api",
          generated_at: "2026-02-23T00:00:00.000Z",
        },
      }),
    ).toThrow();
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

describe("structure fingerprint on selector tools (additive)", () => {
  const meta = {
    type: "extract",
    domain: "a.test",
    url_pattern: "a.test/p",
    version: 1,
    generated_at: "2026-01-01T00:00:00.000Z",
    selectors: { f: validSet },
  };
  const def = (m: object) => ({ name: "t", description: "d", inputSchema: {}, _ghost_meta: m });

  it("parses legacy selector tools without a structure and does not invent one", () => {
    const t = ToolDefSchema.parse(def(meta));
    expect("structure" in t._ghost_meta).toBe(false);
  });

  it("round-trips a stored structure fingerprint", () => {
    const structure = { v: 1, root: "abc", nodes: 12, regions: [["body>main", "h1", 9]], sketch: "1,2,3", deps: { "h3": [["h1", "s1"]] } };
    const t = ToolDefSchema.parse(def({ ...meta, structure }));
    expect((t._ghost_meta as { structure?: unknown }).structure).toEqual(structure);
  });

  it("rejects a malformed structure", () => {
    expect(() => ToolDefSchema.parse(def({ ...meta, structure: { v: 2 } }))).toThrow();
  });
});
