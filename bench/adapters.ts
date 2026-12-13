/**
 * The ONLY file in bench/ that touches HyperCrawl internals.
 *
 * Every suite calls through these wrappers so that when a workstream changes an
 * internal signature, the fix lands here and nowhere else. Only the PRD's
 * "stable contracts" are used:
 *
 *   looksBlocked(html, status?)            packages/core/src/escalate.ts
 *   acquireData(url, needle, deps)         packages/core/src/waterfall.ts
 *   succeeded(intent, r)                   packages/core/src/acquire.ts
 *   normalizeWaterfall(r)                  packages/mcp-server/src/rung-runners.ts
 *   runExtractTool(tool, html)             packages/core/src/extract.ts
 *   generateTemplate(input, llm)           packages/toolgen/src/generate.ts
 *   htmlToMarkdown(html)                   packages/core/src/markdown.ts
 *   extractEmbeddedData(html, opts?)       packages/core/src/hydration.ts
 *   createServer(deps) + tools/list        packages/mcp-server/src/index.ts (tool-surface suite)
 *
 * Source is imported by relative path with `.js` specifiers (the repo uses
 * moduleResolution "Bundler"; tsx maps `.js` to the `.ts` source).
 */

import { looksBlocked } from "../packages/core/src/escalate.js";
import { acquireData, type AcquireDeps } from "../packages/core/src/waterfall.js";
import { succeeded, type Intent } from "../packages/core/src/acquire.js";
import { normalizeWaterfall } from "../packages/mcp-server/src/rung-runners.js";
import { runExtractTool } from "../packages/core/src/extract.js";
import { generateTemplate, type LlmClient } from "../packages/toolgen/src/generate.js";
import { htmlToMarkdown } from "../packages/core/src/markdown.js";
import { extractEmbeddedData } from "../packages/core/src/hydration.js";
import type { ToolDef, Template } from "../packages/shared/src/schema.js";

export type { ToolDef, Template };

/** Block detection: true when the response should be treated as a block. */
export function detectBlock(html: string, status?: number): boolean {
  return looksBlocked(html, status);
}

export interface FakeReplay {
  ok: boolean;
  status: number;
  data: unknown;
}

export interface DataIntentRun {
  /** Did the data rung count as success for a data intent? */
  success: boolean;
  /** Which waterfall tier produced the result. */
  via: string;
  /** The data the rung would hand back to the caller (normalized). */
  data: unknown;
}

/**
 * Run the data waterfall (rungs 0/1) with injected fake IO, normalize it the way
 * the MCP rung runner does, and apply the intent-aware success predicate.
 */
export async function runDataIntent(opts: {
  url: string;
  html: string;
  needle: string;
  replay?: FakeReplay;
}): Promise<DataIntentRun> {
  const deps: AcquireDeps = {
    fetchHtml: async () => opts.html,
  };
  if (opts.replay) {
    const canned = opts.replay;
    deps.findApiTemplate = () => ({
      request: { url: `${opts.url}/__bench_api`, method: "GET", headers: {} },
    });
    deps.replay = async () => ({ ok: canned.ok, status: canned.status, data: canned.data });
  }
  const raw = await acquireData(opts.url, opts.needle, deps);
  const rung = normalizeWaterfall(raw);
  const intent: Intent = opts.needle ? { kind: "data", needle: opts.needle } : { kind: "data" };
  return { success: succeeded(intent, rung), via: String(rung.via), data: rung.data };
}

export interface ExtractRun {
  fields: Record<string, string[]>;
  misses: string[];
}

/** Run a stored extract tool against (possibly redesigned) HTML. */
export function runExtract(tool: ToolDef, html: string): ExtractRun {
  const r = runExtractTool(tool, html);
  return { fields: r.fields, misses: r.misses };
}

/** Generate a template from HTML using a (fake) LLM client. */
export async function runToolgen(url: string, html: string, llm: LlmClient): Promise<Template> {
  return generateTemplate({ url, html, now: "2026-01-01T00:00:00.000Z" }, llm);
}

export type { LlmClient };

export function markdownOf(html: string): string {
  return htmlToMarkdown(html);
}

export function embeddedOf(html: string): unknown[] {
  return extractEmbeddedData(html);
}

export interface ListedTool {
  name: string;
  /** JSON.stringify of the tool entry exactly as tools/list returns it. */
  bytes: number;
}

/**
 * Build the MCP server in-process and read tools/list, as a client would see it.
 * Run tools are wired with inert stubs (they need a database otherwise), so the
 * surface matches a `hypercrawl serve` with runs enabled. `toolsets` is the
 * HYPERCRAWL_TOOLSETS value; undefined measures the default surface.
 * Imported lazily: the server pulls in browser and database modules the other
 * suites do not need.
 */
export async function listToolSurface(
  toolsets: string | undefined,
  opts: { evaluate?: boolean } = {},
): Promise<{ tools: ListedTool[]; listBytes: number }> {
  const [{ createServer }, { Client }, { InMemoryTransport }] = await Promise.all([
    import("../packages/mcp-server/src/index.js"),
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/inMemory.js"),
  ]);
  const inert = async () => { throw new Error("bench: inert run store"); };
  const runTools = new Proxy({ tenantId: () => "bench", knownKinds: ["crawl"] } as Record<string, unknown>, {
    get: (target, key) => (typeof key === "string" && key in target ? target[key] : inert),
  });
  const saved = { toolsets: process.env.HYPERCRAWL_TOOLSETS, evaluate: process.env.HYPERCRAWL_EVALUATE };
  delete process.env.HYPERCRAWL_TOOLSETS;
  if (opts.evaluate) process.env.HYPERCRAWL_EVALUATE = "1";
  else delete process.env.HYPERCRAWL_EVALUATE;
  try {
    const server = createServer({
      registry: {} as never, tenantId: "bench", version: "bench", fetchHtml: async () => "",
      runTools: runTools as never, ...(toolsets !== undefined ? { toolsets } : {}),
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "bench", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const { tools } = await client.listTools();
    await Promise.all([client.close(), server.close()]);
    return {
      tools: tools.map((t) => ({ name: t.name, bytes: JSON.stringify(t).length })),
      listBytes: JSON.stringify({ tools }).length,
    };
  } finally {
    if (saved.toolsets !== undefined) process.env.HYPERCRAWL_TOOLSETS = saved.toolsets;
    if (saved.evaluate !== undefined) process.env.HYPERCRAWL_EVALUATE = saved.evaluate;
    else delete process.env.HYPERCRAWL_EVALUATE;
  }
}
