import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  htmlToMarkdown,
  runExtractTool,
  extractPageData,
  withDrivablePage,
  acquireData,
  toApiTemplateMeta,
  replayApi as defaultReplayApi,
  makeSinglePassLearn,
  openRecordingSession,
  type BackendId,
  type DrivablePageOptions,
  type CrawlAction,
  type CapturedRequest,
} from "@hypercrawl/core";
import {
  ALL_TOOL_TYPES,
  createAnthropicAgentModel,
  createGuard,
  createPlaywrightDriver,
  createPuppeteerDriver,
  isToolType,
  runAgent as runAgentReal,
  runVisionLoop as runVisionLoopReal,
  type AgentRunConfig,
  type AgentResult,
  type ToolType,
  type VisionLoopConfig,
  type VisionLoopResult,
} from "@hypercrawl/agent";
import type { Page as PuppeteerPage } from "puppeteer";
import type { Registry } from "@hypercrawl/registry";
import type { Template } from "@hypercrawl/shared";
import type { Cookie } from "@hypercrawl/bridge";

export interface FetchOpts {
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
  actions?: CrawlAction[];
  /**
   * Which browser runtime the capture runs on: "playwright" (default) or "puppeteer"
   * (puppeteer-extra-plugin-stealth escalation). Threaded straight into core's
   * FetchOptions.backend; omitted => unchanged default behavior (playwright).
   */
  backend?: BackendId;
  /** Run a real (non-headless) window. Default true (headless). */
  headless?: boolean;
}

/** Host (sans leading www.) for the registry api-template lookup. Mirrors the
 *  splitUrl() normalization inside core's acquireData so the pre-resolved lookup
 *  keys match the sync hook's (d, p). Empty string when unparseable. */
function hostOfApi(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** Pathname for the registry api-template lookup (matches acquireData). */
function pathOfApi(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

export interface ServerDeps {
  fetchHtml: (url: string, opts?: FetchOpts) => Promise<string>;
  registry: Registry;
  /**
   * Tenant the server operates on. P0: a single tenant for the whole process,
   * defaulted at the boundary (HYPERCRAWL_TENANT_ID || 'local').
   * TODO P1 — derive tenant per-request from the authed api-key / Firebase
   * context instead of a process-wide constant.
   */
  tenantId: string;
  version: string;
  generate?: (input: { url: string; html: string }) => Promise<Template>;
  getCookies?: (domain: string) => Promise<Cookie[]>;
  /**
   * Run the autonomous browse-AND-act agent. Injectable for tests (a fake avoids
   * any network/browser); when omitted, a real model + Playwright driver + guard
   * are constructed and a chromium page is launched + torn down per call.
   */
  runAgent?: (config: AgentRunConfig) => Promise<AgentResult>;
  /**
   * Run the Computer-Use (vision) loop — the `driver: "vision"` path of the agent
   * tool (Batch 3). Injectable for tests (a fake transport + injected page avoids any
   * network/browser); when omitted, `runVisionLoop` opens its own headful page and
   * calls Anthropic with the computer-use beta. Kept a SEPARATE seam from `runAgent`
   * because the two loops have different config/result shapes (the vision loop owns its
   * own page lifecycle + step/cost guards; there is no shared driver/model/guard triple
   * to inject).
   */
  runVisionLoop?: (config: VisionLoopConfig) => Promise<VisionLoopResult>;
  /**
   * Replay a stored API request for the hypercrawl_data waterfall fast path.
   * Injectable for tests (a fake avoids any network); defaults to core's replayApi.
   */
  replayApi?: typeof defaultReplayApi;
  /**
   * Learn a page's data API by opening a recording browser pass. Injectable for
   * tests (a fake avoids any browser); when omitted, a real recording session
   * (withDrivablePage + recordApiTraffic) is opened. Only invoked by hypercrawl_data
   * when called with learn=true.
   */
  learnApi?: (url: string, needle: string) => Promise<CapturedRequest | null>;
}

/**
 * Default production one-pass learn: a {fetchHtml, learnApi} pair backed by a
 * SINGLE recording browser session. fetchHtml renders the page and caches the
 * captured data API; learnApi distills it from that cache — so learn=true reuses
 * the one HTML pass instead of double-launching a second browser. A fresh pair is
 * built per request so its capture cache never leaks across calls. Mirrors
 * defaultRunAgent — browser-touching glue constructed only when not injected.
 *
 * The recording session opens on the requested backend (Batch 2 backendizes the
 * learn tier the same way Batch 1 backendized capture): `openRecordingSession`
 * resolves "playwright" (default) or "puppeteer" from the threaded opts, so a
 * `backend: "puppeteer"` data job records its data API on the stealth backend.
 * Omitted backend/headless => unchanged default (playwright, headless).
 */
function defaultSinglePassLearn(
  opts: Pick<DrivablePageOptions, "backend" | "headless"> = {},
): ReturnType<typeof makeSinglePassLearn> {
  return makeSinglePassLearn(() =>
    openRecordingSession({
      ...(opts.backend !== undefined ? { backend: opts.backend } : {}),
      ...(opts.headless !== undefined ? { headless: opts.headless } : {}),
    }),
  );
}

export { buildServerDeps, type BuildServerDepsOptions } from "./deps.js";

/** Per-run browser-runtime selection for the default agent path (parity with capture). */
interface RunAgentBackendOpts {
  /** "playwright" (default) or "puppeteer" (puppeteer-extra-plugin-stealth escalation). */
  backend?: BackendId;
  /** Run a real (non-headless) window. Default true (headless). */
  headless?: boolean;
}

/**
 * Default production runAgent: construct the real Anthropic model + a driver on the
 * requested backend + guard, launch a session-less page on that backend, drive it, then
 * tear down. Backend defaults to playwright (so omitted == today's behavior); puppeteer
 * opens the stealth page and wraps it with the Puppeteer driver adapter. The injected
 * test seam (`deps.runAgent`) keeps the plain `(config) => result` signature — backend
 * only matters on this real path, which actually opens a browser.
 */
async function defaultRunAgent(
  config: AgentRunConfig,
  backendOpts: RunAgentBackendOpts = {},
): Promise<AgentResult> {
  const model = createAnthropicAgentModel({ apiKey: process.env.ANTHROPIC_API_KEY });
  const guard = createGuard(config.guard);
  const backend = backendOpts.backend ?? "playwright";
  const drivable = await withDrivablePage({
    storageState: config.storageState,
    ...(backendOpts.backend !== undefined ? { backend: backendOpts.backend } : {}),
    ...(backendOpts.headless !== undefined ? { headless: backendOpts.headless } : {}),
  });
  try {
    // withDrivablePage returns the live page (Playwright Page on the default path;
    // Puppeteer page through the same field on the puppeteer path — see core's
    // DrivablePage doc). Pick the matching adapter so the shared loop drives either.
    const driver =
      backend === "puppeteer"
        ? createPuppeteerDriver(drivable.page as unknown as PuppeteerPage)
        : createPlaywrightDriver(drivable.page);
    return await runAgentReal(config, { model, driver, guard });
  } finally {
    await drivable.close();
  }
}

// zod mirror of core's CrawlAction, so MCP callers can drive SPA/search portals.
const actionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("click"), selector: z.string(), timeoutMs: z.number().optional() }),
  z.object({ type: z.literal("fill"), selector: z.string(), value: z.string(), timeoutMs: z.number().optional() }),
  z.object({ type: z.literal("waitForSelector"), selector: z.string(), timeoutMs: z.number().optional() }),
  z.object({ type: z.literal("waitForTimeout"), ms: z.number() }),
]);

// Per-job browser-runtime selection, shared by the crawl/data/extract input schemas.
// Both are optional; omitting them resolves to the unchanged default (playwright,
// headless). `backend: "puppeteer"` opts a job into the puppeteer-extra-plugin-stealth
// escalation; `headless: false` opens a real (non-headless) window. The agent tool is
// intentionally NOT extended here (Batch 2).
const backendSchema = z.enum(["playwright", "puppeteer"]).optional();
const headlessSchema = z.boolean().optional();

export function createServer(deps: ServerDeps): McpServer {
  const server = new McpServer({ name: "hypercrawl", version: deps.version });

  server.registerTool(
    "hypercrawl_status",
    { description: "Report HyperCrawl version and registry tool count.", inputSchema: {} },
    async () => {
      const count = (await deps.registry.listAll(deps.tenantId)).length;
      return { content: [{ type: "text" as const, text: `HyperCrawl ${deps.version} — ${count} site templates in registry.` }] };
    },
  );

  server.registerTool(
    "hypercrawl_crawl",
    {
      description:
        "Fetch a URL (rendered) and return LLM-ready markdown. For SPA/search portals, " +
        "pass waitUntil='networkidle' and actions (click/fill/wait) to drive the page before capture. " +
        "Pass includeData=true to also surface the data BEHIND the page — embedded JSON payloads " +
        "and detected frameworks — as a structured JSON block (ignored when format='html').",
      inputSchema: {
        url: z.string().url(),
        format: z.enum(["markdown", "html"]).optional(),
        waitUntil: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
        actions: z.array(actionSchema).optional(),
        includeData: z.boolean().optional(),
        backend: backendSchema,
        headless: headlessSchema,
      },
    },
    async ({ url, format, waitUntil, actions, includeData, backend, headless }) => {
      const html = await deps.fetchHtml(url, {
        waitUntil,
        actions: actions as CrawlAction[] | undefined,
        ...(backend ? { backend } : {}),
        ...(headless !== undefined ? { headless } : {}),
      });
      await deps.registry.recordRequest(deps.tenantId, new URL(url).hostname, "ok");
      if (includeData && format !== "html") {
        const { markdown, embedded, frameworks, dataHints } = extractPageData(html);
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ markdown, embedded, frameworks, dataHints }, null, 2) }],
        };
      }
      const out = format === "html" ? html : htmlToMarkdown(html);
      return { content: [{ type: "text" as const, text: out }] };
    },
  );

  server.registerTool(
    "hypercrawl_data",
    {
      description:
        "Acquire the DATA behind a page via the three-tier waterfall: (1) browserless replay of a " +
        "learned API template, (2) hydration (structured JSON embedded in the rendered HTML), " +
        "(3) markdown floor. Pass `needle` (a substring you expect in the data) to target the right " +
        "payload. Returns the structured AcquireResult {source, data?, embedded?, markdown?, learned?} as JSON. " +
        "Pass learn=true to open a one-time recording browser pass that discovers and persists the " +
        "page's data API, so every subsequent call short-circuits to browserless replay.",
      inputSchema: {
        url: z.string().url(),
        needle: z.string().optional(),
        learn: z.boolean().optional(),
        backend: backendSchema,
        headless: headlessSchema,
      },
    },
    async ({ url, needle, learn, backend, headless }) => {
      // Per-job capture options threaded into the browser tiers of the waterfall
      // (hydration / markdown). Omitted => unchanged default. The same backend/headless
      // now also steer the learn recording session (Batch 2 backendizes that path), so a
      // puppeteer data job records its data API on the stealth backend too.
      const captureOpts: FetchOpts = {
        ...(backend ? { backend } : {}),
        ...(headless !== undefined ? { headless } : {}),
      };
      // For learn=true: an injected learnApi (tests) keeps the explicit two-call
      // contract; otherwise build a one-pass pair so the single HTML render also
      // captures the data API — no second browser launch. The recording session opens
      // on the requested backend (parity with the non-learn capture above).
      const onePass =
        learn && !deps.learnApi
          ? defaultSinglePassLearn({
              ...(backend ? { backend } : {}),
              ...(headless !== undefined ? { headless } : {}),
            })
          : null;
      const learnDeps = learn
        ? onePass
          ? { fetchHtml: onePass.fetchHtml, learnApi: onePass.learnApi }
          : { learnApi: deps.learnApi! }
        : {};
      // The registry is async, but acquireData's findApiTemplate is a sync hook
      // (it lives in the core engine, unchanged). Pre-resolve the per-tenant API
      // template up front and hand acquireData a memoized sync lookup that returns
      // it for the matching host/path. Behavior is identical: a hit replays
      // browserlessly, a miss falls through to the browser tiers.
      const preApi = await deps.registry.findApiTemplate(deps.tenantId, hostOfApi(url), pathOfApi(url));
      const result = await acquireData(url, needle ?? "", {
        replay: deps.replayApi ?? defaultReplayApi,
        fetchHtml: (u) => deps.fetchHtml(u, captureOpts),
        findApiTemplate: (d, p) => {
          if (!preApi) return null;
          if (preApi.meta.domain !== d) return null;
          if (p !== undefined && preApi.template.url_pattern !== p) return null;
          return { request: preApi.meta.request };
        },
        // storeApiTemplate is fire-and-forget in the waterfall (maybeLearn does
        // not await it); kick off the async upsert without blocking the result.
        storeApiTemplate: (d, p, req) => {
          void deps.registry
            .upsertApiTemplate(deps.tenantId, toApiTemplateMeta(d, p, req, () => new Date()))
            .catch((err) => console.error("hypercrawl_data: upsertApiTemplate failed (non-fatal)", err));
        },
        ...learnDeps,
      });
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.registerTool(
    "hypercrawl_tools",
    {
      description: "List generated site tools in the registry, optionally filtered by domain.",
      inputSchema: { domain: z.string().optional() },
    },
    async ({ domain }) => {
      const templates = domain
        ? await deps.registry.findByDomain(deps.tenantId, domain)
        : await deps.registry.listAll(deps.tenantId);
      const lines = templates.flatMap((t) => t.tools.map((tool) => `${t.domain}  ${tool.name} — ${tool.description}`));
      return { content: [{ type: "text" as const, text: lines.length ? lines.join("\n") : "No tools in registry." }] };
    },
  );

  server.registerTool(
    "hypercrawl_extract",
    {
      description: "Run a generated extract tool against a URL and return matched fields.",
      inputSchema: {
        url: z.string().url(),
        domain: z.string(),
        tool: z.string(),
        backend: backendSchema,
        headless: headlessSchema,
      },
    },
    async ({ url, domain, tool, backend, headless }) => {
      const templates = await deps.registry.findByDomain(deps.tenantId, domain);
      const def = templates.flatMap((t) => t.tools).find((t) => t.name === tool);
      if (!def) {
        return { isError: true, content: [{ type: "text" as const, text: `Tool ${tool} not found for ${domain}.` }] };
      }
      const html = await deps.fetchHtml(url, {
        ...(backend ? { backend } : {}),
        ...(headless !== undefined ? { headless } : {}),
      });
      const result = runExtractTool(def, html);
      // Self-repair: persist any heal-recovered selectors back into the template
      // so the repair survives across requests. Non-fatal — a write failure must
      // not break the extract response.
      for (const [field, h] of Object.entries(result.healed)) {
        deps.registry
          .promoteHealedSelector(deps.tenantId, domain, def._ghost_meta.url_pattern, field, h)
          .catch((err) => console.error("hypercrawl_extract: promoteHealedSelector failed (non-fatal)", err));
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.registerTool(
    "hypercrawl_generate",
    {
      description: "Generate reusable scraping tools for a URL's site using the configured LLM, and save them to the registry.",
      inputSchema: { url: z.string().url() },
    },
    async ({ url }) => {
      if (!deps.generate) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "Tool generation is not configured (set ANTHROPIC_API_KEY and pass a `generate` dep).",
            },
          ],
        };
      }
      const html = await deps.fetchHtml(url);
      const template = await deps.generate({ url, html });
      await deps.registry.upsert(deps.tenantId, template);
      const names = template.tools.map((t) => t.name).join(", ");
      return {
        content: [
          {
            type: "text" as const,
            text: `Generated ${template.tools.length} tools for ${template.domain}: ${names || "(none)"}.`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "hypercrawl_cookie_sync",
    {
      description: "Pull fresh cookies for a domain from the connected Collector browser (via the WS bridge).",
      inputSchema: { domain: z.string().min(1) },
    },
    async ({ domain }) => {
      if (!deps.getCookies) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "Cookie bridge not configured. Run `hypercrawl serve` and load the Collector extension.",
            },
          ],
        };
      }
      const cookies = await deps.getCookies(domain);
      const names = cookies.map((c) => c.name).join(", ");
      return {
        content: [
          {
            type: "text" as const,
            text: `Synced ${cookies.length} cookies for ${domain}: ${names || "(none)"}.`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "hypercrawl_agent",
    {
      description:
        "Autonomous browse-AND-act agent: given a goal + start URL, an LLM drives a live " +
        "browser under an allowlist + budget guard until it finishes. Returns the structured " +
        "result (data/finalUrl/finalMarkdown/transcript/stoppedReason for the DOM driver, " +
        "stoppedReason/finalUrl/finalText/transcript for the vision driver). Two driving " +
        "modalities, selected with `driver`: \"dom\" (DEFAULT) uses DOM snapshots + " +
        "read_page/click/type/navigate tools — fast, structured, schema-constrainable; " +
        "\"vision\" uses Anthropic Computer Use (screenshot -> click-at-x/y/type/key/scroll) " +
        "for targets where DOM snapshots fail (canvas UIs, heavy obfuscation, visual-only " +
        "controls). `schema` and `allowActions` apply to the DOM driver only.",
      inputSchema: {
        url: z.string().url(),
        goal: z.string().min(1),
        // Driving modality. "dom" (default) = the Batch 2 DOM agent; "vision" = the
        // Batch 3 Computer-Use loop. Omitted => "dom", so existing callers are unchanged.
        driver: z.enum(["dom", "vision"]).optional(),
        schema: z.record(z.unknown()).optional(),
        allowDomains: z.array(z.string()).optional(),
        allowActions: z.array(z.string()).optional(),
        maxSteps: z.number().optional(),
        maxUsd: z.number().optional(),
        // Per-job browser runtime: "puppeteer" runs the agent on the stealth backend.
        // Omitted => playwright (unchanged default). headless:false opens a real window.
        backend: z.enum(["playwright", "puppeteer"]).optional(),
        headless: z.boolean().optional(),
      },
    },
    async ({ url, goal, driver, schema, allowDomains, allowActions, maxSteps, maxUsd, backend, headless }) => {
      let host: string;
      try {
        host = new URL(url).hostname.replace(/^www\./, "");
      } catch {
        return { isError: true, content: [{ type: "text" as const, text: `Invalid url: ${url}` }] };
      }

      // --- Vision driver path (Batch 3): the Computer-Use loop. -----------------------
      // The vision loop owns its own page lifecycle + step/cost guards and has no
      // allowDomains/allowActions/schema surface (it drives raw mouse/keyboard, not a
      // tool allowlist), so those DOM-only fields are intentionally NOT threaded here.
      // backend/headless still apply (they open the page); headless defaults to FALSE in
      // the loop itself (headful is the vision norm) when omitted.
      if (driver === "vision") {
        const visionConfig: VisionLoopConfig = {
          goal,
          url,
          // The vision loop's guards are mandatory; default conservatively (a vision step
          // is a screenshot + a model call). These mirror the DOM agent's defaults so the
          // tool's budget story is consistent across drivers.
          maxSteps: maxSteps ?? 25,
          maxUsd: maxUsd ?? 1.0,
          ...(backend !== undefined ? { backend } : {}),
          ...(headless !== undefined ? { headless } : {}),
          apiKey: process.env.ANTHROPIC_API_KEY,
        };
        // Injected runVisionLoop (tests) takes only config; the real path opens its own
        // headful page and calls Anthropic with the computer-use beta.
        const visionResult = deps.runVisionLoop
          ? await deps.runVisionLoop(visionConfig)
          : await runVisionLoopReal(visionConfig);
        return { content: [{ type: "text" as const, text: JSON.stringify(visionResult, null, 2) }] };
      }

      // --- DOM driver path (default, Batch 2): the read_page/click/type/navigate agent. -
      let actions: ToolType[];
      if (allowActions && allowActions.length > 0) {
        const bad = allowActions.filter((a) => !isToolType(a));
        if (bad.length) {
          return { isError: true, content: [{ type: "text" as const, text: `Unknown allowActions: ${bad.join(", ")}` }] };
        }
        actions = allowActions.filter(isToolType);
      } else {
        actions = [...ALL_TOOL_TYPES];
      }
      const config: AgentRunConfig = {
        goal,
        startUrl: url,
        guard: {
          allowDomains: allowDomains && allowDomains.length > 0 ? allowDomains : [host],
          allowActions: actions,
          maxSteps: maxSteps ?? 25,
          maxUsd: maxUsd ?? 1.0,
          timeoutMs: 300000,
        },
        ...(schema ? { schema } : {}),
      };
      // Injected runAgent (tests) takes only config; the real default path also honors the
      // per-job backend/headless selection (it actually opens a browser).
      const result = deps.runAgent
        ? await deps.runAgent(config)
        : await defaultRunAgent(config, {
            ...(backend !== undefined ? { backend } : {}),
            ...(headless !== undefined ? { headless } : {}),
          });
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    },
  );

  return server;
}
