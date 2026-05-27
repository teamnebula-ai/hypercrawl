import * as cheerio from "cheerio";
import type { ToolDef } from "@hypercrawl/shared";
import { resolveSelector } from "./selector.js";

export interface ExtractResult {
  fields: Record<string, string[]>;
  misses: string[];
}

export function runExtractTool(tool: ToolDef, html: string): ExtractResult {
  const $ = cheerio.load(html);
  const fields: Record<string, string[]> = {};
  const misses: string[] = [];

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
