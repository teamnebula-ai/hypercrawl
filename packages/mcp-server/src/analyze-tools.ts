import { z } from "zod";
import { egressUrl } from "./egress-url.js";
import { cheerio } from "@hypercrawl/core";
import type { CheerioAPI } from "cheerio";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { reduceDom, structuralDigest } from "@hypercrawl/core";

interface StoredSelector {
  method?: string;
  selector: string;
  confidence?: number;
}
interface StoredSelectorSet {
  primary: StoredSelector;
  fallbacks: StoredSelector[];
}
/**
 * A generated tool as the registry stores it.
 *
 * Templates persisted by hypercrawl_generate carry their selector map under
 * `_ghost_meta` (see shared/src/schema.ts) — `_meta` is accepted too because
 * that is the shape the plan's fixtures use. Reading only `_meta` would score
 * every REAL tool as having zero fields: a green unit test over an empty
 * production report, which is the silent-empty failure this tool exists to
 * detect in others.
 */
export interface StoredTool {
  name: string;
  _ghost_meta?: { type?: string; url_pattern?: string; selectors?: Record<string, StoredSelectorSet> };
  _meta?: { selectors?: Record<string, StoredSelectorSet> };
}

export interface ToolQuality {
  tool: string;
  /** "api-replay" tools replay a captured request and have no fields to score. */
  kind: "selectors" | "api-replay";
  urlPattern?: string;
  note?: string;
  fields: Array<{
    field: string;
    resolved: boolean;
    matchedSelector?: string;
    confidence?: number;
  }>;
  healthy: number;
  broken: number;
}

/** Match count for a selector, treating a malformed one as zero (never throws). */
function matchCount($: CheerioAPI, selector: string): number {
  try {
    return $(selector).length;
  } catch {
    return 0;
  }
}

/**
 * Score a generated tool against live HTML: for each field, walk primary then
 * confidence-ordered fallbacks and report the first that resolves.
 *
 * This is the drift signal. A tool whose fields resolve only via low-confidence
 * fallbacks is one redesign from breaking, which is worth knowing BEFORE it
 * starts returning empty data in production.
 */
export function scoreTool(tool: StoredTool, html: string): ToolQuality {
  if (tool._ghost_meta?.type === "api") {
    // A captured API request has no selectors. Scoring it as 0 healthy / 0 broken
    // made working replay templates look empty, so say what it is instead.
    const urlPattern = tool._ghost_meta.url_pattern;
    return {
      tool: tool.name,
      kind: "api-replay",
      ...(urlPattern ? { urlPattern } : {}),
      note:
        "Saved API request, replayed by hypercrawl_data; field scoring does not apply. " +
        "Run hypercrawl_data on a matching URL to check it still answers.",
      fields: [],
      healthy: 0,
      broken: 0,
    };
  }
  const $ = cheerio.load(html);
  const selectors = tool._ghost_meta?.selectors ?? tool._meta?.selectors ?? {};
  const fields: ToolQuality["fields"] = [];

  for (const [field, set] of Object.entries(selectors)) {
    const ordered = [
      set.primary,
      ...[...set.fallbacks].sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0)),
    ];
    const hit = ordered.find((s) => matchCount($, s.selector) > 0);
    fields.push(
      hit
        ? { field, resolved: true, matchedSelector: hit.selector, confidence: hit.confidence }
        : { field, resolved: false },
    );
  }

  return {
    tool: tool.name,
    kind: "selectors",
    fields,
    healthy: fields.filter((f) => f.resolved).length,
    broken: fields.filter((f) => !f.resolved).length,
  };
}

export interface AnalyzeDeps {
  fetchHtml: (url: string) => Promise<string>;
  listTools: (domain: string) => Promise<StoredTool[]>;
}

export function registerAnalyzeTools(server: McpServer, deps: AnalyzeDeps): void {
  server.registerTool(
    "hypercrawl_analyze",
    {
      description:
        "Report a page's structure without extracting from it: a reduced DOM (interactive " +
        "and content-bearing elements only) plus a structural digest. Use this to decide " +
        'what is worth generating a tool for before calling hypercrawl_extract {action:"generate"}.',
      inputSchema: { url: egressUrl(), maxChars: z.number().int().positive().optional() },
    },
    async ({ url, maxChars }) => {
      const html = await deps.fetchHtml(url);
      const cap = maxChars ?? 12000;
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                url,
                bytes: html.length,
                digest: structuralDigest(html, cap),
                reduced: reduceDom(html, cap),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    "hypercrawl_quality",
    {
      description:
        "Score a domain's generated tools against the live page: how many fields still " +
        "resolve, and whether via the primary selector or a lower-confidence fallback. " +
        "A tool surviving only on fallbacks is one redesign from breaking — check this " +
        "before trusting a template that has not run recently. Saved API-request tools " +
        "are listed with kind \"api-replay\" and no fields; check those with hypercrawl_data.",
      inputSchema: { url: egressUrl(), domain: z.string() },
    },
    async ({ url, domain }) => {
      const [html, tools] = await Promise.all([deps.fetchHtml(url), deps.listTools(domain)]);
      const report = tools.map((t) => scoreTool(t, html));
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                url,
                domain,
                toolCount: report.length,
                totalBroken: report.reduce((n, r) => n + r.broken, 0),
                tools: report,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}
