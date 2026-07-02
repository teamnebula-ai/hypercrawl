import { structuralDigest } from "@hypercrawl/core";

export function buildPrompt(url: string, html: string): string {
  return [
    "You generate web-scraping tool definitions for a single web page.",
    'Return ONLY JSON: { "tools": ToolDef[] } where each ToolDef is',
    '{ name, description, inputSchema (JSON Schema object), _ghost_meta: { domain, url_pattern, type:"extract", version:1, generated_at, selectors: { <field>: { primary:{method,selector,confidence}, fallbacks:[...] } } } }.',
    'method is "by_data" (data-*/id/testid) or "by_context" (tag/class/structure). confidence in [0,1].',
    "Prefer stable selectors; give 1-2 fallbacks per field.",
    `URL: ${url}`,
    // Indented, hierarchy-aware digest: nesting via indentation, and repeated
    // siblings collapsed to "… (×N similar)" — the head of any such run is the
    // element to target for a list/card extractor.
    "DOM digest (indented by nesting; repeated siblings collapsed):",
    structuralDigest(html),
  ].join("\n");
}
