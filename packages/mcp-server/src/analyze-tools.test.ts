import { describe, it, expect } from "vitest";
import { scoreTool } from "./analyze-tools.js";

const HTML = `<html><body>
  <h1 class="title">Widget</h1>
  <span data-price="9.99">$9.99</span>
</body></html>`;

const tool = {
  name: "widget_extract",
  _meta: {
    selectors: {
      title: {
        primary: { method: "by_data", selector: "h1.title", confidence: 0.9 },
        fallbacks: [{ method: "by_context", selector: "h1", confidence: 0.5 }],
      },
      price: {
        primary: { method: "by_data", selector: "[data-price]", confidence: 0.95 },
        fallbacks: [],
      },
      missing: {
        primary: { method: "by_data", selector: ".nope", confidence: 0.8 },
        fallbacks: [{ method: "by_context", selector: "#alsonope", confidence: 0.4 }],
      },
    },
  },
};

describe("scoreTool", () => {
  it("counts fields that resolve against the live html", () => {
    const q = scoreTool(tool, HTML);
    expect(q.healthy).toBe(2);
    expect(q.broken).toBe(1);
  });

  it("reports which selector matched and its confidence", () => {
    const title = scoreTool(tool, HTML).fields.find((f) => f.field === "title")!;
    expect(title.resolved).toBe(true);
    expect(title.matchedSelector).toBe("h1.title");
    expect(title.confidence).toBe(0.9);
  });

  it("marks a field broken when neither primary nor fallback matches", () => {
    const missing = scoreTool(tool, HTML).fields.find((f) => f.field === "missing")!;
    expect(missing.resolved).toBe(false);
    expect(missing.matchedSelector).toBeUndefined();
  });

  it("falls back to a lower-confidence selector when the primary misses", () => {
    const onlyFallback = {
      name: "t",
      _meta: {
        selectors: {
          title: {
            primary: { method: "by_data", selector: ".gone", confidence: 0.9 },
            fallbacks: [{ method: "by_context", selector: "h1", confidence: 0.5 }],
          },
        },
      },
    };
    const q = scoreTool(onlyFallback, HTML);
    expect(q.healthy).toBe(1);
    expect(q.fields[0]!.matchedSelector).toBe("h1");
    expect(q.fields[0]!.confidence).toBe(0.5);
  });

  it("returns an empty report for a tool with no selectors", () => {
    const q = scoreTool({ name: "empty", _meta: { selectors: {} } }, HTML);
    expect(q.fields).toEqual([]);
    expect(q.healthy).toBe(0);
    expect(q.broken).toBe(0);
  });

  it("scores a REAL registry tool, whose selectors live under _ghost_meta", () => {
    // Templates persisted by hypercrawl_generate use _ghost_meta (shared/src/schema.ts).
    // Reading only _meta would report zero fields for every production tool — a green
    // test over an empty report, which is exactly the drift this tool must catch.
    const real = {
      name: "widget_extract",
      _ghost_meta: {
        selectors: {
          title: {
            primary: { method: "by_data", selector: "h1.title", confidence: 0.9 },
            fallbacks: [],
          },
          missing: {
            primary: { method: "by_data", selector: ".nope", confidence: 0.8 },
            fallbacks: [],
          },
        },
      },
    };
    const q = scoreTool(real, HTML);
    expect(q.healthy).toBe(1);
    expect(q.broken).toBe(1);
    expect(q.fields.find((f) => f.field === "title")!.matchedSelector).toBe("h1.title");
  });

  it("labels a selector tool as kind selectors", () => {
    expect(scoreTool(tool, HTML).kind).toBe("selectors");
  });

  it("reports an API-replay tool as such instead of a zero-field extractor", () => {
    // Live finding 2026-10-11: both lu.ma_api templates replayed fine through
    // hypercrawl_data, but quality scored them 0 healthy / 0 broken, which read
    // as empty templates worth deleting.
    const api = {
      name: "lu.ma_api",
      _ghost_meta: {
        type: "api",
        domain: "lu.ma",
        url_pattern: "/discover",
        request: { url: "https://api.lu.ma/discover", method: "GET", headers: {} },
      },
    };
    const q = scoreTool(api, HTML);
    expect(q.kind).toBe("api-replay");
    expect(q.urlPattern).toBe("/discover");
    expect(q.note).toMatch(/hypercrawl_data/);
    expect(q.fields).toEqual([]);
    expect(q.broken).toBe(0);
  });

  it("treats a malformed selector as unmatched rather than throwing", () => {
    const bad = {
      name: "t",
      _meta: {
        selectors: {
          title: {
            primary: { method: "by_data", selector: "h1:::bad", confidence: 0.9 },
            fallbacks: [],
          },
        },
      },
    };
    expect(() => scoreTool(bad, HTML)).not.toThrow();
    expect(scoreTool(bad, HTML).broken).toBe(1);
  });
});
