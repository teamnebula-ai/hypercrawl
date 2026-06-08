import * as cheerio from "cheerio";
import type { ToolDef } from "@hypercrawl/shared";
import { resolveSelector } from "./selector.js";
import { htmlToMarkdown } from "./markdown.js";
import { extractEmbeddedData, type EmbeddedDataRecord } from "./hydration.js";
import { detectFramework, type Framework, type DataHint } from "./framework.js";

export interface ExtractResult {
  fields: Record<string, string[]>;
  misses: string[];
}

export interface PageData {
  markdown: string;
  embedded: EmbeddedDataRecord[];
  frameworks: Framework[];
  dataHints: DataHint[];
}

// Surface the data BEHIND the page in one pass: the rendered markdown (what the
// front-end shows) alongside the embedded JSON payloads and framework signals
// (the data the page hydrates from). Lets callers scrape the structured source
// instead of re-parsing scraped text.
export function extractPageData(html: string): PageData {
  const { frameworks, dataHints } = detectFramework(html);
  return {
    markdown: htmlToMarkdown(html),
    embedded: extractEmbeddedData(html),
    frameworks,
    dataHints,
  };
}

export function runExtractTool(tool: ToolDef, html: string): ExtractResult {
  const $ = cheerio.load(html);
  const fields: Record<string, string[]> = {};
  const misses: string[] = [];

  // Only selector-based ghost meta carries DOM selectors; api/hydration metas
  // have nothing to resolve here.
  if (!("selectors" in tool._ghost_meta)) {
    return { fields, misses };
  }

  for (const [field, set] of Object.entries(tool._ghost_meta.selectors)) {
    const resolved = resolveSelector($, set);
    if (!resolved.matched) {
      misses.push(field);
      continue;
    }
    const values = $(resolved.selector)
      .map((_, el) => $(el).text().trim())
      .get()
      .filter((t) => t.length > 0);
    fields[field] = values;
  }
  return { fields, misses };
}
