import * as cheerio from "cheerio";
import type { CheerioAPI } from "cheerio";
import type { SelectorSet, ToolDef } from "@hypercrawl/shared";
import { resolveSelector } from "./selector.js";
import { healSelector, type HealInput, type HealStrategy } from "./heal.js";
import { htmlToMarkdown } from "./markdown.js";
import { extractEmbeddedData, type EmbeddedDataRecord } from "./hydration.js";
import { detectFramework, type Framework, type DataHint } from "./framework.js";

// A field whose stored selector broke but was recovered by the heal cascade.
export interface HealedField {
  selector: string;
  strategy: HealStrategy;
  confidence: number;
}

export interface ExtractResult {
  fields: Record<string, string[]>;
  misses: string[];
  // Fields recovered by the self-heal cascade after their stored selector
  // missed. Empty when nothing needed healing.
  healed: Record<string, HealedField>;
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

// Collect non-empty trimmed text from every element a selector matches.
function textValues($: CheerioAPI, selector: string): string[] {
  return $(selector)
    .map((_, el) => $(el).text().trim())
    .get()
    .filter((t) => t.length > 0);
}

// Translate a stored SelectorSet into the heal cascade's input. The fingerprint
// hint comes from whichever selector in the set carries one (primary first).
function healInputFromSet(set: SelectorSet): HealInput {
  const fingerprint = set.primary.fingerprint ?? set.fallbacks.find((f) => f.fingerprint)?.fingerprint;
  return {
    primary: { selector: set.primary.selector, method: set.primary.method },
    fallbacks: set.fallbacks.map((f) => ({ selector: f.selector, method: f.method })),
    fingerprint,
  };
}

export function runExtractTool(tool: ToolDef, html: string): ExtractResult {
  const $ = cheerio.load(html);
  const fields: Record<string, string[]> = {};
  const misses: string[] = [];
  const healed: Record<string, HealedField> = {};

  // Only selector-based ghost meta carries DOM selectors; api/hydration metas
  // have nothing to resolve here.
  if (!("selectors" in tool._ghost_meta)) {
    return { fields, misses, healed };
  }

  for (const [field, set] of Object.entries(tool._ghost_meta.selectors)) {
    const resolved = resolveSelector($, set);
    if (resolved.matched) {
      fields[field] = textValues($, resolved.selector);
      continue;
    }

    // Stored selector(s) broke — likely a site redesign. Before recording a
    // miss, try the structural heal cascade. Only count it as a recovery if it
    // yields real content; a healed selector that matches an empty element is
    // not a recovery.
    const heal = healSelector($, healInputFromSet(set));
    if (heal) {
      const values = textValues($, heal.selector);
      if (values.length > 0) {
        fields[field] = values;
        healed[field] = {
          selector: heal.selector,
          strategy: heal.strategy,
          confidence: heal.confidence,
        };
        continue;
      }
    }
    misses.push(field);
  }
  return { fields, misses, healed };
}
