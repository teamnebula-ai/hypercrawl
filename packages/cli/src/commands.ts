import { existsSync } from "node:fs";
import { fetchRenderedHtml, fetchRenderedPages, htmlToMarkdown, runExtractTool, type CrawlAction, type PaginateOptions } from "@hypercrawl/core";
import { openDb, Registry } from "@hypercrawl/registry";
import { loadConfig } from "@hypercrawl/shared";
import { createAnthropicClient, generateTemplate, type LlmClient } from "@hypercrawl/toolgen";
import { startBridgeServer, type Cookie } from "@hypercrawl/bridge";
import { loadLocalSession } from "./session.js";

type Env = Record<string, string | undefined>;

export async function doctor(env: Env = process.env): Promise<string> {
  const cfg = loadConfig(env);
  const lines: string[] = [];
  lines.push(`Node: ${process.version}`);
  lines.push(`Data dir: ${cfg.dataDir}`);
  lines.push(`Registry DB: ${cfg.dbPath} (${existsSync(cfg.dbPath) ? "exists" : "will be created"})`);
  lines.push(`Anthropic key: ${cfg.hasAnthropicKey ? "present" : "MISSING"}`);
  lines.push(`WS bridge port: ${cfg.wsPort}`);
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
  } = {},
): Promise<string> {
  const fetchHtml = opts.fetchHtml ?? fetchRenderedHtml;
  const fetchPages = opts.fetchPages ?? fetchRenderedPages;

  // Seed the context with a locally-saved authed session when one exists for the
  // host (matching the serve path's www-normalization). No session -> plain crawl.
  let storageState;
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    storageState = loadLocalSession(env, host) ?? undefined;
  } catch {
    storageState = undefined;
  }
  const session = storageState ? { storageState } : {};

  if (opts.paginate) {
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

export function toolsCmd(env: Env, domain: string | undefined): string {
  const cfg = loadConfig(env);
  const reg = new Registry(openDb(cfg.dbPath));
  const templates = domain ? reg.findByDomain(domain) : reg.listAll();
  const lines = templates.flatMap((t) => t.tools.map((tool) => `${t.domain}\t${tool.name}\t${tool.description}`));
  return lines.length ? lines.join("\n") : "No tools in registry. Run `hypercrawl generate <url>` or `hypercrawl import <registry.db>`.";
}

export function importCmd(env: Env, srcPath: string): string {
  const cfg = loadConfig(env);
  const reg = new Registry(openDb(cfg.dbPath));
  const n = reg.importLegacy(srcPath);
  return `Imported ${n} templates from ${srcPath} into ${cfg.dbPath}.`;
}

export interface GenerateOpts {
  llm?: LlmClient;
  fetchHtml?: (url: string) => Promise<string>;
}

export async function generateCmd(env: Env, url: string, opts: GenerateOpts = {}): Promise<string> {
  const cfg = loadConfig(env);
  const llm = opts.llm ?? (cfg.hasAnthropicKey && env.ANTHROPIC_API_KEY ? createAnthropicClient(env.ANTHROPIC_API_KEY) : null);
  if (!llm) {
    return "Cannot generate tools: ANTHROPIC_API_KEY is not set. Set it in your environment and retry.";
  }
  const fetchHtml = opts.fetchHtml ?? fetchRenderedHtml;
  const html = await fetchHtml(url);
  const template = await generateTemplate({ url, html }, llm);
  const reg = new Registry(openDb(cfg.dbPath));
  reg.upsert(template);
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
  const cfg = loadConfig(env);
  const reg = new Registry(openDb(cfg.dbPath));
  const templates = reg.findByDomain(domain);
  const def = templates.flatMap((t) => t.tools).find((t) => t.name === toolName);
  if (!def) {
    return `Tool ${toolName} not found for ${domain}. Run \`hypercrawl tools --domain ${domain}\` to list available.`;
  }
  const html = await fetchHtml(url);
  const result = runExtractTool(def, html);
  reg.bumpHit(domain, def._ghost_meta.url_pattern);
  return JSON.stringify(result, null, 2);
}

export interface CookiesOpts {
  pullCookies?: (domain: string) => Promise<Cookie[]>;
}

export async function cookiesSyncCmd(env: Env, domain: string, opts: CookiesOpts = {}): Promise<string> {
  const cfg = loadConfig(env);
  if (opts.pullCookies) {
    const cookies = await opts.pullCookies(domain);
    return JSON.stringify({ domain, count: cookies.length, cookies }, null, 2);
  }
  // Production path: ephemeral bridge, wait for Collector extension, pull, shut down.
  const bridge = await startBridgeServer({ port: cfg.wsPort, handlers: {} });
  try {
    const deadline = Date.now() + 30_000;
    let lastErr: unknown;
    while (Date.now() < deadline) {
      try {
        const cookies = await bridge.callExtension<Cookie[]>({ type: "cookies.pull", domain }, 5_000);
        return JSON.stringify({ domain, count: cookies.length, cookies }, null, 2);
      } catch (err) {
        lastErr = err;
        if (!(err instanceof Error) || !/bridge_unavailable/.test(err.message)) throw err;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    throw lastErr ?? new Error("timed out waiting for the Collector extension to connect");
  } finally {
    await bridge.stop();
  }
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

export function buildServeOptions(env: Env, overrides: ServeOverrides = {}): ServeOptions {
  return {
    transport: overrides.transport ?? "stdio",
    httpHost: overrides.httpHost ?? env.HYPERCRAWL_HTTP_HOST ?? "127.0.0.1",
    httpPort: Number(overrides.httpPort ?? env.HYPERCRAWL_HTTP_PORT ?? 9967),
  };
}
