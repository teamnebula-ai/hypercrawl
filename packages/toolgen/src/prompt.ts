import { reduceDom } from "@hypercrawl/core";

export function buildPrompt(url: string, html: string): string {
  return [
    "You generate web-scraping tool definitions for a single web page.",
    'Return ONLY JSON: { "tools": ToolDef[] } where each ToolDef is',
    '{ name, description, inputSchema (JSON Schema object), _ghost_meta: { domain, url_pattern, type:"extract", version:1, generated_at, selectors: { <field>: { primary:{method,selector,confidence}, fallbacks:[...] } } } }.',
    'method is "by_data" (data-*/id/testid) or "by_context" (tag/class/structure). confidence in [0,1].',
    "Prefer stable selectors; give 1-2 fallbacks per field.",
    `URL: ${url}`,
    "DOM digest:",
    reduceDom(html),
  ].join("\n");
}
