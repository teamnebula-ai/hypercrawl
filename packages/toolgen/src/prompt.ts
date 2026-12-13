import { structuralDigest } from "@hypercrawl/core";

export function buildPrompt(url: string, html: string, fields?: string[]): string {
  return [
    "You generate web-scraping tool definitions for a single web page.",
    'Return ONLY JSON: { "tools": ToolDef[] } where each ToolDef is',
    '{ name, description, inputSchema (JSON Schema object), _ghost_meta: { domain, url_pattern, type:"extract", version:1, generated_at, selectors: { <field>: { primary:{method,selector,confidence}, fallbacks:[...], multiple?:boolean } } } }.',
    'method is "by_data" (data-*/id/testid) or "by_context" (tag/class/structure). confidence in [0,1].',
    "Prefer stable selectors; give 1-2 fallbacks per field.",
    "Every selector is checked against this page: it must match at least one element with visible text.",
    "A single-value field's selector must match exactly ONE element; for a list field (one value per",
    "matching element, e.g. every result title) set multiple:true.",
    ...(fields && fields.length > 0
      ? [`Extract exactly these fields (use these names as the selector keys): ${fields.join(", ")}.`]
      : []),
    `URL: ${url}`,
    // Indented, hierarchy-aware digest: nesting via indentation, and repeated
    // siblings collapsed to "… (×N similar)" — the head of any such run is the
    // element to target for a list/card extractor.
    "DOM digest (indented by nesting; repeated siblings collapsed):",
    structuralDigest(html),
  ].join("\n");
}

export interface SelectorFailure {
  tool: string;
  field: string;
  // Selectors that were tried for the field (empty when the field was missing).
  tried: string[];
  reason: string;
}

/** Second-round prompt: list the fields whose selectors failed and ask for replacements. */
export function buildRepairPrompt(url: string, html: string, failures: SelectorFailure[]): string {
  return [
    "Some CSS selectors you generated for this page failed validation against the page HTML.",
    "Return ONLY JSON: { \"repairs\": [ { tool, field, primary:{method,selector,confidence}, fallbacks:[...], multiple?:boolean } ] }",
    "with one entry per failing field below. Each selector must match at least one element with visible",
    "text; a single-value field must match exactly ONE element (narrow it), or set multiple:true if the",
    "field really is a list. Omit a field you cannot fix.",
    "Failing fields:",
    ...failures.map(
      (f) => `- ${f.tool}.${f.field}: ${f.reason}${f.tried.length ? ` (tried: ${f.tried.join(" | ")})` : ""}`,
    ),
    `URL: ${url}`,
    "DOM digest (indented by nesting; repeated siblings collapsed):",
    structuralDigest(html),
  ].join("\n");
}
