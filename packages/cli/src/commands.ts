import { existsSync } from "node:fs";
import { isLinkedInDomain, assertNoLinkedInStorageState, LINKEDIN_PROFILE_REQUIRED, fetchRenderedHtml, fetchRenderedPages, getBackend, htmlToMarkdown, runExtractTool, sweepDomains, summarize, withDrivablePage, egressFetch, withDocumentRouting, fetchDocumentHtml, documentsEnabled, kindFromUrl, type DocumentFetcher, type BackendId, type CrawlAction, type PaginateOptions, type SweepFetch, type SweepResult, isMachineEndpoint } from "@hypercrawl/core";
import { Registry, getSession } from "@hypercrawl/registry";
import { loadConfig, resolveCapabilities, formatCapabilities, llmEnabled } from "@hypercrawl/shared";
import type { LlmClient } from "@hypercrawl/toolgen";
import { type Cookie } from "@hypercrawl/bridge";
import {
  ALL_TOOL_TYPES,
  createGuard,
  createPlaywrightDriver,
  createPuppeteerDriver,
  type AgentResult,
  type AgentRunConfig,
  type Guard,
  type GuardConfig,
  type PageDriver,
  type ToolType,
} from "@hypercrawl/browser";
import type { AgentModel } from "@hypercrawl/agent";
import type { Page as PuppeteerPage } from "puppeteer";
import { pullCookiesViaBridge } from "./session.js";
type Env = Record<string, string | undefined>;

/** The LLM commands' refusal while HYPERCRAWL_LLM is off (the default). */
const LLM_OFF =
  "the LLM rungs are off. Set HYPERCRAWL_LLM=1 and a model credential (ANTHROPIC_API_KEY, " +
  "HYPERCRAWL_LLM_PROVIDER=hermes with HERMES_LLM_URL, or HYPERCRAWL_LLM_PROVIDER=cursor).";

/**
 * Resolve the tenant for CLI / self-host operations. P0: a single tenant for
 * the whole process, defaulted at the boundary.
 * TODO P1 — derive tenant from the authed api-key / Firebase context.
 */
function tenantOf(env: Env): string {
  return env.HYPERCRAWL_TENANT_ID || "local";
}

/**
 * Install state of one browser engine, mirroring hypercrawl-mcp's chromiumStatus
 * pattern: resolve the engine's executablePath via its backend, then existsSync the
 * binary. Puppeteer's executablePath() may throw or return "" when its Chromium is
 * not fetched; getBackend(...) maps that to null and we report it as not installed.
 */
function engineStatus(engine: BackendId): { installed: boolean; path: string } {
  let path = "";
  try {
    path = getBackend(engine).executablePath() ?? "";
  } catch {
    path = "";
  }
  return { installed: path ? existsSync(path) : false, path };
}

export async function doctor(env: Env = process.env): Promise<string> {
  const cfg = loadConfig(env);
  const lines: string[] = [];
  lines.push(`Node: ${process.version}`);
  lines.push(`Data dir: ${cfg.dataDir}`);
  lines.push(`Database: ${env.DATABASE_URL ? "DATABASE_URL set" : "DATABASE_URL MISSING (registry/sessions unavailable)"}`);
  lines.push(`Tenant: ${tenantOf(env)}`);
  lines.push(`Anthropic key: ${cfg.hasAnthropicKey ? "present" : "MISSING"}`);
  lines.push(`WS bridge port: ${cfg.wsPort}`);
  // Both browser engines (playwright default, puppeteer opt-in). Report each
  // engine's install state + executablePath so a missing Chromium is diagnosed
  // here rather than as a cryptic launch failure mid-job.
  for (const engine of ["playwright", "puppeteer"] as const) {
    const s = engineStatus(engine);
    lines.push(
      `Engine ${engine}: ${s.installed ? "installed" : "NOT installed"}${s.path ? ` (${s.path})` : ""}`,
    );
  }
  lines.push(...formatCapabilities(resolveCapabilities(env)));
  return lines.join("\n");
}

export async function crawlCmd(
  env: Env,
  url: string,
  format: "markdown" | "html",
  opts: {
    waitUntil?: "load" | "domcontentloaded" | "networkidle";
    actions?: CrawlAction[];
    paginate?: PaginateOptions;
    // Injectable for tests; default to the real Playwright-backed fetchers.
    fetchHtml?: typeof fetchRenderedHtml;
    fetchPages?: typeof fetchRenderedPages;
    /** Document byte fetcher (tests); defaults to the egress-checked fetch. */
    fetchDocument?: DocumentFetcher;
  } = {},
): Promise<string> {
  // PDF / Office URLs are fetched and extracted to markdown instead of rendered, as
  // on the MCP crawl and acquire paths (core/documents). HYPERCRAWL_DOCUMENTS=0 opts out.
  const docOpts = { env, ...(opts.fetchDocument ? { fetchBytes: opts.fetchDocument } : {}) };
  const fetchHtml = withDocumentRouting(opts.fetchHtml ?? fetchRenderedHtml, docOpts);
  const fetchPages = opts.fetchPages ?? fetchRenderedPages;

  // Seed the context with a stored authed session when one exists for the host.
  // The real hostname is passed through — getSession's candidate walk already
  // tries the exact host first, then www/apex variants, so stripping here only
  // hid www-saved sessions from their own crawls. No session -> plain crawl.
  let storageState;
  try {
    const host = new URL(url).hostname;
    storageState = (await getSession(tenantOf(env), host)) ?? undefined;
  } catch {
    storageState = undefined;
  }
  const session = storageState ? { storageState } : {};

  if (opts.paginate) {
    // A document has no next page: return it whole.
    if (documentsEnabled(env) && kindFromUrl(url)) {
      const doc = await fetchDocumentHtml(url, docOpts);
      if (doc) return format === "html" ? doc : htmlToMarkdown(doc);
    }
    const pages = await fetchPages(url, {
      waitUntil: opts.waitUntil,
      actions: opts.actions,
      paginate: opts.paginate,
      ...session,
    });
    const sep = format === "html" ? "\n<!-- ── page break ── -->\n" : "\n\n---\n\n";
    return pages.map((h) => (format === "html" ? h : htmlToMarkdown(h))).join(sep);
  }
  const html = await fetchHtml(url, { waitUntil: opts.waitUntil, actions: opts.actions, ...session });
  return format === "html" ? html : htmlToMarkdown(html);
}

export interface AgentOpts {
  /** Natural-language goal driving the run (required). */
  goal: string;
  /** Optional JSON Schema (already parsed) for the final `data` payload. */
  schema?: Record<string, unknown>;
  /** Hostnames the agent may navigate to. Defaults to [host of start-url]. */
  allowDomains?: string[];
  /** Permitted tool types. Defaults to ALL_TOOL_TYPES. */
  allowActions?: ToolType[];
  /** Max model steps. Default 25. */
  maxSteps?: number;
  /** Max cumulative USD spend. Default 1.0. */
  maxUsd?: number;
  /** Wall-clock budget ms. Default 300000. */
  timeoutMs?: number;
  /** Anthropic model id. Default claude-sonnet-4-6. */
  model?: string | AgentModel;
  /**
   * Browser runtime for the live page: "playwright" (default) or "puppeteer" (the
   * stealth backend). Omitted => playwright (unchanged). Ignored when `driver` is injected.
   */
  backend?: BackendId;
  /** Run a real (non-headless) window. Default true (headless). Ignored when `driver` is injected. */
  headless?: boolean;
  /** Injectable real/fake PageDriver (tests inject a fake; prod launches Playwright). */
  driver?: PageDriver;
  /**
   * Injectable guard factory (tests inspect the resolved GuardConfig; return a
   * Guard to override, or undefined/void to use the default createGuard).
   */
  buildGuard?: (cfg: GuardConfig) => Guard | undefined | void;
}

/**
 * Run the autonomous browse-AND-act agent and return the AgentResult as JSON.
 *
 * Builds an AgentRunConfig from args + env (defaults: maxSteps=25, maxUsd=1.0,
 * allowActions=ALL_TOOL_TYPES, allowDomains=[host of start-url] when omitted,
 * timeoutMs=300000, model=claude-sonnet-4-6), seeds storageState via
 * the stored session (getSession) for the start host, constructs the real model + driver + guard
 * (each injectable for tests), runs runAgent, and serializes the result.
 */
export async function agentCmd(env: Env, startUrl: string, opts: AgentOpts): Promise<string> {
  let host: string;
  try {
    host = new URL(startUrl).hostname;
  } catch {
    throw new Error(`hypercrawl agent: <start-url> must be an absolute URL, got "${startUrl}"`);
  }
  // The LLM package loads only when the rungs are on (an injected model is an explicit
  // opt-in). Refuse before the session lookup and before Chromium opens: with no model
  // the run would load the page and then fail on its first model step.
  if (typeof opts.model !== "object" && !llmEnabled(env)) {
    throw new Error(`hypercrawl agent: ${LLM_OFF}`);
  }
  const agent = await import("@hypercrawl/agent");
  if (typeof opts.model !== "object") {
    const unavailable = agent.agentModelUnavailable(env);
    if (unavailable) throw new Error(`hypercrawl agent: ${unavailable}`);
  }

  const allowDomains = opts.allowDomains && opts.allowDomains.length > 0 ? opts.allowDomains : [host];
  const allowActions = opts.allowActions && opts.allowActions.length > 0 ? opts.allowActions : [...ALL_TOOL_TYPES];
  const guardConfig: GuardConfig = {
    allowDomains,
    allowActions,
    maxSteps: opts.maxSteps ?? 25,
    maxUsd: opts.maxUsd ?? 1.0,
    timeoutMs: opts.timeoutMs ?? 300000,
  };

  const storageState = (await getSession(tenantOf(env), host)) ?? undefined;

  const config: AgentRunConfig = {
    goal: opts.goal,
    startUrl,
    guard: guardConfig,
    ...(opts.schema ? { schema: opts.schema } : {}),
    ...(storageState ? { storageState } : {}),
  };

  const guard: Guard = opts.buildGuard?.(guardConfig) ?? createGuard(guardConfig);

  // Route through the provider seam rather than hardcoding Anthropic. This
  // bypassed resolveAgentModel entirely, so HYPERCRAWL_LLM_PROVIDER=hermes was
  // honoured by the MCP server and silently ignored by `hypercrawl agent` — the
  // CLI went to Anthropic whatever the config said, and with no key that is an
  // error on the first step.
  const model: AgentModel =
    typeof opts.model === "object"
      ? opts.model
      : typeof opts.model === "string" && env.ANTHROPIC_API_KEY
        ? // An explicit model-id override is an Anthropic-specific knob; honor
          // it only when the key to use it exists.
          agent.createAnthropicAgentModel({ apiKey: env.ANTHROPIC_API_KEY, model: opts.model })
        : // Same env-driven ladder as the MCP server. auto falls back to the
          // local Cursor ask client when the shim cannot be reached.
          agent.resolveAgentModel(env);

  // Driver: injected fake in tests; otherwise launch a real, session-seeded
  // Playwright page and tear it down after the run.
  if (opts.driver) {
    const result = await agent.runAgent(config, { model, driver: opts.driver, guard });
    return JSON.stringify(result, null, 2);
  }

  const backend = opts.backend ?? "playwright";
  const drivable = await withDrivablePage({
    storageState,
    ...(opts.backend !== undefined ? { backend: opts.backend } : {}),
    ...(opts.headless !== undefined ? { headless: opts.headless } : {}),
  });
  try {
    // Pick the adapter matching the opened page (Playwright Page on the default path;
    // Puppeteer page through the same field on the puppeteer path — see core's DrivablePage).
    const driver =
      backend === "puppeteer"
        ? createPuppeteerDriver(drivable.page as unknown as PuppeteerPage)
        : createPlaywrightDriver(drivable.page);
    const result: AgentResult = await agent.runAgent(config, { model, driver, guard });
    return JSON.stringify(result, null, 2);
  } finally {
    await drivable.close();
  }
}

export async function toolsCmd(env: Env, domain: string | undefined): Promise<string> {
  const tenantId = tenantOf(env);
  const reg = new Registry();
  const templates = domain ? await reg.findByDomain(tenantId, domain) : await reg.listAll(tenantId);
  const lines = templates.flatMap((t) => t.tools.map((tool) => `${t.domain}\t${tool.name}\t${tool.description}`));
  return lines.length ? lines.join("\n") : "No tools in registry. Run `hypercrawl generate <url>` or `hypercrawl import <registry.db>`.";
}

export async function importCmd(env: Env, srcPath: string): Promise<string> {
  const tenantId = tenantOf(env);
  const reg = new Registry();
  const n = await reg.importLegacy(srcPath, tenantId);
  return `Imported ${n} templates from ${srcPath} into tenant ${tenantId}.`;
}

export interface GenerateOpts {
  llm?: LlmClient;
  fetchHtml?: (url: string) => Promise<string>;
}

export async function generateCmd(env: Env, url: string, opts: GenerateOpts = {}): Promise<string> {
  const cfg = loadConfig(env);
  // Same seam the agent uses. This hardcoded Anthropic, so a project configured
  // for Hermes was told to set ANTHROPIC_API_KEY — advice that was wrong for
  // its own configuration, and the reason the message below now names both.
  if (!opts.llm && !llmEnabled(env)) return `Cannot generate tools: ${LLM_OFF}`;
  const toolgen = await import("@hypercrawl/toolgen");
  const llm = opts.llm ?? toolgen.resolveToolgenClient(env) ?? null;
  if (!llm) {
    return (
      "Cannot generate tools: no model is configured. Set ANTHROPIC_API_KEY, " +
      "HYPERCRAWL_LLM_PROVIDER=hermes with HERMES_LLM_URL, or " +
      "HYPERCRAWL_LLM_PROVIDER=cursor with HYPERCRAWL_CURSOR_BIN and CURSOR_API_KEY."
    );
  }
  const fetchHtml = opts.fetchHtml ?? fetchRenderedHtml;
  const html = await fetchHtml(url);
  const template = await toolgen.generateTemplate({ url, html }, llm);
  const reg = new Registry();
  await reg.upsert(tenantOf(env), template);
  const names = template.tools.map((t) => t.name).join(", ") || "(none)";
  return `Generated ${template.tools.length} tools for ${template.domain}: ${names}`;
}

export async function extractCmd(
  env: Env,
  url: string,
  domain: string,
  toolName: string,
  fetchHtml: (url: string) => Promise<string> = fetchRenderedHtml,
): Promise<string> {
  const tenantId = tenantOf(env);
  const reg = new Registry();
  const templates = await reg.findByDomain(tenantId, domain);
  const def = templates.flatMap((t) => t.tools).find((t) => t.name === toolName);
  if (!def) {
    return `Tool ${toolName} not found for ${domain}. Run \`hypercrawl tools --domain ${domain}\` to list available.`;
  }
  const html = await fetchHtml(url);
  const result = runExtractTool(def, html);
  await reg.bumpHit(tenantId, domain, def._ghost_meta.url_pattern);
  // Self-repair: persist heal-recovered selectors so the template heals on use.
  for (const [field, h] of Object.entries(result.healed)) {
    await reg.promoteHealedSelector(tenantId, domain, def._ghost_meta.url_pattern, field, h);
  }
  return JSON.stringify(result, null, 2);
}

export interface CookiesOpts {
  pullCookies?: (domain: string) => Promise<Cookie[]>;
}

export async function cookiesSyncCmd(env: Env, domain: string, opts: CookiesOpts = {}): Promise<string> {
  if (isLinkedInDomain(domain)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  const pull = opts.pullCookies ?? ((d: string) => pullCookiesViaBridge(env, d));
  const cookies = await pull(domain);
  assertNoLinkedInStorageState({ cookies });
  return JSON.stringify({ domain, count: cookies.length, cookies }, null, 2);
}

export interface ServeOptions {
  transport: "stdio" | "http";
  httpHost: string;
  httpPort: number;
}

export interface ServeOverrides {
  transport?: "stdio" | "http";
  httpHost?: string;
  httpPort?: number;
}

const DEFAULT_HTTP_PORT = 9967;

// A bindable TCP port is an INTEGER in [1, 65535]. A finiteness-only guard is not
// enough: port 0 is the canonical "let the OS pick a RANDOM ephemeral port" — the
// exact silent misbinding this resolver exists to prevent — and negatives,
// fractionals, and out-of-range values (>65535) are never bindable. All are finite,
// so `Number.isFinite` would wave them through to httpServer.listen(), which then
// either binds a random port (0) or throws a raw RangeError (out of range).
function isValidPort(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

// Resolve the HTTP listen port. An explicit --http-port override (already
// finiteness-checked by index.ts's numericOption, so finite-or-undefined) wins,
// but is still range-checked here: a valid-number-but-invalid-port arg (0,
// negative, out-of-range) is an explicit user mistake, so it THROWS a clear usage
// error (mirroring numericOption's throw-on-bad-arg policy). Otherwise
// HYPERCRAWL_HTTP_PORT is parsed and validated as a real port; a malformed value
// (a typo, "5m", "Infinity"), an empty/unset one (Number("") === 0), or a
// finite-but-invalid one (0, negative, >65535, fractional) FALLS BACK to the
// default — the env-var policy of shared/config.ts's pickNum — so the server never
// silently binds a random ephemeral port or crashes on an out-of-range value.
function resolveHttpPort(override: number | undefined, raw: string | undefined): number {
  if (override !== undefined) {
    if (!isValidPort(override)) {
      throw new Error(`--http-port must be an integer between 1 and 65535 (got ${override})`);
    }
    return override;
  }
  if (!raw || raw.trim() === "") return DEFAULT_HTTP_PORT;
  const n = Number(raw);
  return isValidPort(n) ? n : DEFAULT_HTTP_PORT;
}

export function buildServeOptions(env: Env, overrides: ServeOverrides = {}): ServeOptions {
  return {
    transport: overrides.transport ?? "stdio",
    httpHost: overrides.httpHost ?? env.HYPERCRAWL_HTTP_HOST ?? "127.0.0.1",
    httpPort: resolveHttpPort(overrides.httpPort, env.HYPERCRAWL_HTTP_PORT),
  };
}

/**
 * Endpoints that answer with JSON or RSS and therefore need no browser. Everything
 * else is a careers page that has to be rendered, because the listings are usually
 * injected by script.
 */

/** Plain-fetch budget per board page. iCIMS pages answered in 1–3 s on 2026-09-15. */
const MACHINE_FETCH_TIMEOUT_MS = 30_000;

function formatSweepRow(r: SweepResult): string {
  const head = `${r.status.padEnd(21)} ${r.domain}`;
  switch (r.status) {
    case "matched":
      return `${head}  ${r.vendor}/${r.token} · ${r.jobCount} roles · AI: ${(r.aiRoles ?? []).join(", ")}`;
    case "no_signal":
      return `${head}  ${r.vendor}/${r.token} · ${r.jobCount} roles · fingerprint did not fire`;
    default:
      return `${head}  ${r.vendor}${r.note ? ` · ${r.note}` : ""}`;
  }
}

/**
 * Sweep company domains for hiring signals.
 *
 * Sequential by default. Raising `--concurrency` risks both the crawler host (each
 * capture is a browser) and the residential proxy's concurrent-tunnel limit, so it is
 * an explicit decision rather than a default.
 */
export async function jobsCmd(
  env: Env,
  domains: string[],
  opts: {
    concurrency?: number;
    json?: boolean;
    // Injectable for tests; defaults to the real renderer and the egress-checked fetch.
    fetchHtml?: typeof fetchRenderedHtml;
    fetchApi?: typeof globalThis.fetch;
  } = {},
): Promise<string> {
  const fetchHtml = opts.fetchHtml ?? fetchRenderedHtml;
  const fetchApi = opts.fetchApi ?? egressFetch;

  const sweepFetch: SweepFetch = async (url) => {
    if (isMachineEndpoint(url)) {
      // Bounded, because a sweep is only as fast as its slowest fetch and this path had no
      // timeout at all. That was survivable when every vendor answered in one request; iCIMS
      // pagination makes it up to a hundred sequential fetches per board, and one host that
      // accepts the connection and never answers would park the whole sweep on it forever.
      // A timeout throws, which the sweep already treats as "this URL did not answer".
      const res = await fetchApi(url, {
        headers: {
          accept: "application/json, application/rss+xml;q=0.9, text/html;q=0.8, */*;q=0.1",
        },
        signal: AbortSignal.timeout(MACHINE_FETCH_TIMEOUT_MS),
      });
      return { status: res.status, body: await res.text() };
    }
    try {
      return { status: 200, body: await fetchHtml(url, { waitUntil: "networkidle" }) };
    } catch {
      // A path that does not render is not an error for the sweep — it tries the next.
      return { status: 0, body: "" };
    }
  };

  const streamed: string[] = [];
  const results = await sweepDomains(domains, sweepFetch, {
    concurrency: opts.concurrency ?? 1,
    onResult: (r) => {
      if (!opts.json) streamed.push(formatSweepRow(r));
    },
  });

  const summary = summarize(results);
  if (opts.json) return JSON.stringify({ summary, results }, null, 2);

  const counts = Object.entries(summary)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k}=${n}`)
    .join("  ");
  return [...streamed, "", `${domains.length} domains · ${counts}`].join("\n");
}
