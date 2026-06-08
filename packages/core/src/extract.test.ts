import { describe, it, expect } from "vitest";
import { runExtractTool, extractPageData } from "./extract.js";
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
