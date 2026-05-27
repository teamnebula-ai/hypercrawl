import { describe, it, expect } from "vitest";
import { runExtractTool } from "./extract.js";
import type { ToolDef } from "@hypercrawl/shared";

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
  });
});
