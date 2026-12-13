import { describe, it, expect } from "vitest";
import * as cheerio from "cheerio";
import { runExtractTool, extractPageData } from "./extract.js";
import { computeFingerprint, fingerprintString } from "./heal.js";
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
