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
 *   runDataAcquire(url, opts, deps)        packages/mcp-server/src/acquire-tool.ts (learning loop)
 *   InMemoryCapabilityMemory               packages/registry/src/capability.ts
 *   extractDocument / withDocumentRouting  packages/core/src/documents (documents suite)
 *   createDriver + snapshotToText          packages/agent/src (aria capture script)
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
import { runDataAcquire } from "../packages/mcp-server/src/acquire-tool.js";
import { InMemoryCapabilityMemory } from "../packages/registry/src/capability.js";
import { pathTemplateOf } from "../packages/core/src/acquire.js";
import type { CapturedResponse } from "../packages/core/src/network.js";
import type { CapturedRequest } from "../packages/core/src/api-replay.js";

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
export async function runToolgen(url: string, html: string, llm: LlmClient, fields?: string[]): Promise<Template> {
  return generateTemplate({ url, html, now: "2026-01-01T00:00:00.000Z", ...(fields?.length ? { fields } : {}) }, llm);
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

// ---------------------------------------------------------------------------
// Learning loop: the real data front door (runDataAcquire) over fake IO
// ---------------------------------------------------------------------------

/** Simulated per-call costs (USD) for the learning suite. */
export const LEARNING_COSTS = { render: 0.002, replay: 0.0002, agent: 0.04, toolgen: 0.01 } as const;

export interface LearningPage {
  url: string;
  html: string;
  /** JSON traffic the browser render records on this page. */
  captured?: CapturedResponse[];
  /** What the (fake) DOM agent returns here; null = the agent fails (max_steps). */
  agentData: unknown | null;
  needle?: string;
}

export interface LearningRunResult {
  success: boolean;
  via: string;
  data: unknown;
  /** Simulated cost of this run, including learning (toolgen) spend. */
  costUsd: number;
  learnedApi: boolean;
  learnedExtractor: boolean;
  attempts: Array<{ tier: number; via: string; ok: boolean; artifact?: { kind: string; ok: boolean } }>;
}

/** A fresh, process-local capability memory (the no-DATABASE_URL store). */
export function newLearningMemory(): InMemoryCapabilityMemory {
  return new InMemoryCapabilityMemory();
}

/** Run one acquisition of `page` through the learning loop with fake browser / replay / agent / LLM. */
export async function runLearningAcquire(opts: {
  page: LearningPage;
  memory: InMemoryCapabilityMemory;
  /** Fake API: what replaying `req` returns. */
  replay: (req: CapturedRequest) => FakeReplay;
  /** Canned toolgen model output for extractor generation (none = no LLM configured). */
  llmRaw?: string;
  now: Date;
}): Promise<LearningRunResult> {
  const { page } = opts;
  let cost = 0;
  const captured = new Map<string, CapturedResponse[]>();
  const renders = new Map<string, Promise<string>>();
  const render = (u: string): Promise<string> => {
    let p = renders.get(u);
    if (!p) {
      cost += LEARNING_COSTS.render;
      if (page.captured) captured.set(u, page.captured);
      p = Promise.resolve(page.html);
      renders.set(u, p);
    }
    return p;
  };
  const llm: LlmClient | undefined = opts.llmRaw
    ? { complete: async () => { cost += LEARNING_COSTS.toolgen; return opts.llmRaw!; } }
    : undefined;
  const host = new URL(page.url).hostname.replace(/^www\./, "");
  const outcome = await runDataAcquire(
    page.url,
    page.needle ? { needle: page.needle } : {},
    {
      runWaterfall: async (u, n, learned) => {
        const r = await acquireData(u, n, {
          fetchHtml: render,
          ...(learned?.api && !learned.noReplay ? { findApiTemplate: () => ({ request: learned.api! }) } : {}),
          replay: async (req) => {
            cost += LEARNING_COSTS.replay;
            return opts.replay(req);
          },
        });
        return { ...r, ...(captured.get(u) ? { captured: captured.get(u) } : {}) };
      },
      runSpecialist: async () => null,
      runAgent: async () => {
        cost += LEARNING_COSTS.agent;
        if (page.agentData === null) {
          return { via: "agent", costUsd: LEARNING_COSTS.agent, slotSeconds: 0, blocked: true, reason: "max_steps" };
        }
        return { via: "agent", data: page.agentData, costUsd: LEARNING_COSTS.agent, slotSeconds: 0, blocked: false };
      },
      pageHtml: (u) => render(u).catch(() => null),
      ...(llm
        ? {
            generateExtractor: async (u: string, html: string, fields?: string[]) =>
              (await generateTemplate({ url: u, html, now: opts.now.toISOString(), ...(fields ? { fields } : {}) }, llm)).tools,
          }
        : {}),
      maxUsd: 10,
      now: () => opts.now,
      memory: { store: opts.memory, tenantId: "bench", domain: host, pageType: pathTemplateOf(page.url) },
    },
  );
  return {
    success: !outcome.blocked,
    via: outcome.via,
    data: outcome.data,
    costUsd: cost,
    learnedApi: outcome.learned?.api ?? false,
    learnedExtractor: outcome.learned?.extractor ?? false,
    attempts: outcome.attempts.map((a) => ({
      tier: a.tier, via: a.via, ok: a.ok, ...(a.artifact ? { artifact: a.artifact } : {}),
    })),
  };
}

export type { CapturedResponse, CapturedRequest };

// ---------------------------------------------------------------------------
// Real-page corpus capture (bench/capture.ts) and the live corpus suite
//
//   egressFetch(url, init)                 packages/core/src/egress.ts
//   parseRobots / robotsCrawlDelaySeconds  packages/core/src/robots.ts
//   fetchRenderedDocument(url, opts)       packages/core/src/browser.ts (lazy: pulls in Playwright)
//   resolveToolgenClient(env)              packages/toolgen/src/provider.ts
// ---------------------------------------------------------------------------

import { assertAllowedUrl, egressFetch } from "../packages/core/src/egress.js";
import { proxyFetch } from "./lib/proxy-fetch.js";
import { parseRobots, robotsCrawlDelaySeconds } from "../packages/core/src/robots.js";
import { resolveToolgenClient } from "../packages/toolgen/src/provider.js";

export interface PlainFetchResult {
  status: number;
  finalUrl: string;
  headers: Array<[string, string]>;
  body: string;
}

/**
 * One plain HTTP GET through the project's egress-guarded fetch (public addresses only, ≤ 5 redirects).
 * `headers` adds request headers (a UA profile); `proxy` tunnels through an outbound HTTP(S) proxy,
 * with every hop still held to the egress policy before the proxy is asked to dial it.
 */
export async function plainFetch(url: string, opts: { userAgent: string; timeoutMs: number; accept?: string; headers?: Record<string, string>; proxy?: string }): Promise<PlainFetchResult> {
  const reqHeaders: Record<string, string> = {
    accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
    "accept-language": "en-US,en;q=0.8",
    ...(opts.headers ?? {}),
    "user-agent": opts.userAgent,
    ...(opts.accept ? { accept: opts.accept } : {}),
  };
  if (opts.proxy) {
    const { "user-agent": userAgent, ...rest } = reqHeaders;
    return proxyFetch(url, { proxy: opts.proxy, userAgent: userAgent!, headers: rest, timeoutMs: opts.timeoutMs, checkUrl: async (u) => { await assertAllowedUrl(u); } });
  }
  const res = await egressFetch(url, {
    headers: reqHeaders,
    signal: AbortSignal.timeout(opts.timeoutMs),
  });
  const headers: Array<[string, string]> = [];
  res.headers.forEach((value, key) => headers.push([key, value]));
  // Cap the body so one huge page cannot exhaust memory.
  const buf = Buffer.from(await res.arrayBuffer());
  const body = buf.subarray(0, 8 * 1024 * 1024).toString("utf8");
  return { status: res.status, finalUrl: res.url || url, headers, body };
}

/** The project's robots.txt logic: an `isAllowed(pathAndQuery)` predicate plus the Crawl-delay in seconds. */
export function robotsPolicy(txt: string, userAgentToken: string): { isAllowed: (pathAndQuery: string) => boolean; crawlDelaySeconds?: number } {
  const delay = robotsCrawlDelaySeconds(txt, userAgentToken);
  return { isAllowed: parseRobots(txt, userAgentToken), ...(delay !== undefined ? { crawlDelaySeconds: delay } : {}) };
}

export interface RenderedPage {
  html: string;
  finalUrl: string;
  status?: number;
}

/**
 * A real-browser render through the project's browser layer. Challenge waiting,
 * CAPTCHA solving and stealth are all OFF and the descriptive UA is kept: the
 * corpus records what an honest automated browser is served.
 */
export async function renderPage(url: string, opts: { userAgent: string; timeoutMs: number; proxy?: string }): Promise<RenderedPage> {
  const { fetchRenderedDocument } = await import("../packages/core/src/browser.js");
  let status: number | undefined;
  const doc = await fetchRenderedDocument(url, {
    userAgent: opts.userAgent,
    timeoutMs: opts.timeoutMs,
    waitUntil: "load",
    stealth: false,
    solveChallenge: false,
    solveCaptcha: false,
    leanLoad: true,
    ...(opts.proxy ? { proxy: opts.proxy } : {}),
    onDocumentStatus: (s) => { status = s; },
  });
  return { html: doc.html, finalUrl: doc.finalUrl, ...(status !== undefined ? { status } : {}) };
}

/** The toolgen LLM client the product would use, or undefined when no LLM is configured. */
export function configuredToolgenLlm(env: NodeJS.ProcessEnv = process.env): LlmClient | undefined {
  return resolveToolgenClient(env as Record<string, string | undefined>);
}
// documents suite (Q4)
// ---------------------------------------------------------------------------

import { extractDocument as coreExtractDocument } from "../packages/core/src/documents/extract.js";
import { withDocumentRouting, type DocumentFetcher } from "../packages/core/src/documents/fetch.js";
import { DocumentError, type DocumentLimits } from "../packages/core/src/documents/types.js";
export { documentFixtures, bigXlsx, manyPagesPdf, scannedTextPdf, datesXlsx, toZip64, HARBOUR_SCAN_LINES, type DocFixture } from "../packages/core/src/documents/__fixtures__/generate.js";
export { ocrAvailable } from "../packages/core/src/documents/ocr.js";
import { parseOfficeIsolated } from "../packages/core/src/documents/office.js";
import type { OfficeKind } from "../packages/core/src/documents/types.js";
export { tokenRecall, spanRecall, inOrder, tableCellAccuracy } from "../packages/core/src/documents/__fixtures__/score.js";
export { writeZip as writeZipForBench } from "../packages/core/src/documents/zip.js";

export interface DocRun {
  ok: boolean;
  errorCode?: string;
  ocrPages?: number[];
  kind?: string;
  markdown: string;
  text: string;
  tables: string[][][];
  scanned?: boolean;
  pages?: number;
  pagesExtracted?: number;
  truncatedReasons: string[];
  title?: string;
  author?: string;
}

export async function runDocument(bytes: Uint8Array, limits: Partial<DocumentLimits> = {}): Promise<DocRun> {
  try {
    const { extraction: e } = await coreExtractDocument(bytes, { limits });
    return {
      ok: true, kind: e.kind, markdown: e.markdown, text: e.text, tables: e.tables,
      ...(e.scanned !== undefined ? { scanned: e.scanned } : {}),
      ...(e.ocrPages ? { ocrPages: e.ocrPages } : {}),
      ...(e.pages !== undefined ? { pages: e.pages } : {}),
      ...(e.pagesExtracted !== undefined ? { pagesExtracted: e.pagesExtracted } : {}),
      truncatedReasons: e.truncatedReasons,
      ...(e.title ? { title: e.title } : {}),
      ...(e.author ? { author: e.author } : {}),
    };
  } catch (err) {
    return { ok: false, errorCode: err instanceof DocumentError ? err.code : "ERROR", markdown: "", text: "", tables: [], truncatedReasons: [] };
  }
}

/**
 * The crawl/acquire path for a document URL, with fake IO: the renderer would fail
 * as a download, the fetcher returns the bytes. Returns the crawl markdown and the
 * data-intent verdict for `needle`.
 */
export async function runDocumentAcquire(url: string, bytes: Uint8Array, contentType: string, needle: string): Promise<{
  crawlMarkdown: string;
  dataSource: string;
  needleFound: boolean;
}> {
  const fetchBytes: DocumentFetcher = async (u) => ({ url: u, status: 200, contentType, bytes });
  const render = async (): Promise<string> => { throw new Error("page.goto: Download is starting"); };
  const routed = withDocumentRouting(render, { fetchBytes, env: {} });
  const crawlMarkdown = htmlToMarkdown(await routed(url));
  const r = await acquireData(url, needle, { fetchHtml: (u) => routed(u) });
  const intent: Intent = { kind: "data", needle };
  const verdict = succeeded(intent, normalizeWaterfall(r));
  return { crawlMarkdown, dataSource: r.source, needleFound: verdict };
}

/**
 * Office parse isolation (R7): where a fixture was parsed, and whether the worker's
 * hard timeout and memory cap hold (hanging / allocating worker doubles).
 */
export async function runOfficeIsolation(kind: string, bytes: Uint8Array, double?: "hang" | "oom"): Promise<{ via?: string; errorCode?: string }> {
  const lim = { maxBytes: 25 * 1024 * 1024, maxPages: 200, timeoutMs: double === "hang" ? 200 : 15_000, maxSheetRows: 500, maxSheetCols: 50, worker: true };
  const iso = double
    ? { workerModuleUrl: new URL(`../packages/core/src/documents/__fixtures__/workers/${double}-office.mjs`, import.meta.url).href, maxMemoryMb: 32 }
    : {};
  try {
    const r = await parseOfficeIsolated(kind as OfficeKind, bytes, lim, iso);
    return { via: r.via };
  } catch (err) {
    return { errorCode: err instanceof DocumentError ? err.code : "ERROR" };
  }
}

/** Does a routed document fetch carry the render's proxy (residential rung)? */
export async function documentFetchUsesRenderProxy(bytes: Uint8Array): Promise<boolean> {
  let seen: string | undefined;
  const fetchBytes: DocumentFetcher = async (u, o) => { seen = o.proxy; return { url: u, status: 200, contentType: "application/pdf", bytes }; };
  const routed = withDocumentRouting(async (_u: string, _o?: { proxy?: string }) => "<html></html>", { fetchBytes, env: {} });
  await routed("https://docs.example.test/r.pdf", { proxy: "http://proxy.example.test:8000" });
  return seen === "http://proxy.example.test:8000";
}

export { createDriver, createPlaywrightDriverPage, snapshotToText } from "../packages/agent/src/index.js";

// ---- learn-settle suite (Phase 4 R3): the learning pass's bounded SPA settle
export {
  NetworkActivity,
  SETTLE_DEFAULTS,
  settlePage,
  type PageSignals,
  type SettleProbe,
  type SettleResult,
} from "../packages/core/src/spa-settle.js";

// ---------------------------------------------------------------------------
// R5: browser-context quota shared by replicas, covering every browser kind.
//   TenantQuotas / MemoryQuotaBackend      packages/mcp-server/src/quota.ts
//   BROWSER_KINDS                          packages/mcp-server/src/browser-gate.ts
// ---------------------------------------------------------------------------
import { MemoryQuotaBackend, TenantQuotas } from "../packages/mcp-server/src/quota.js";
import { BROWSER_KINDS } from "../packages/mcp-server/src/browser-gate.js";

/**
 * Two replicas on one shared quota store (in-memory stand-in for the Postgres
 * table, same contract), limit 3: 20 concurrent opens of mixed kinds admit 3;
 * a replica that dies without releasing frees its slots once the lease runs out.
 */
export async function replicaContextQuota(): Promise<{ opened: number; limit: number; reclaimedAfterCrash: boolean; kinds: number }> {
  let t = 0;
  const backend = new MemoryQuotaBackend(() => t);
  const limits = { requestsPerMinute: 0, burst: 0, maxBrowserContexts: 3, usdPerDay: 0 };
  const a = new TenantQuotas({ backend, now: () => t, defaults: limits, contextLeaseMs: 1_000 });
  const b = new TenantQuotas({ backend, now: () => t, defaults: limits, contextLeaseMs: 1_000 });
  const got = await Promise.allSettled(Array.from({ length: 20 }, (_, i) =>
    (i % 2 ? a : b).acquireContext("bench", { kind: BROWSER_KINDS[i % BROWSER_KINDS.length] })));
  const opened = got.filter((g) => g.status === "fulfilled").length;
  a.dispose({ release: false });
  b.dispose({ release: false });
  t = 1_001;
  const c = new TenantQuotas({ backend, now: () => t, defaults: limits, contextLeaseMs: 1_000 });
  const after = await Promise.allSettled(Array.from({ length: 3 }, () => c.acquireContext("bench", { kind: "agent" })));
  c.dispose();
  return { opened, limit: 3, reclaimedAfterCrash: after.every((r) => r.status === "fulfilled"), kinds: BROWSER_KINDS.length };
}
