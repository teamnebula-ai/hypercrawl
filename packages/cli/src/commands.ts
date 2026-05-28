import { existsSync } from "node:fs";
import { fetchRenderedHtml, htmlToMarkdown, runExtractTool } from "@hypercrawl/core";
import { openDb, Registry } from "@hypercrawl/registry";
import { loadConfig } from "@hypercrawl/shared";
import { createAnthropicClient, generateTemplate, type LlmClient } from "@hypercrawl/toolgen";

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

export async function crawlCmd(env: Env, url: string, format: "markdown" | "html"): Promise<string> {
  const html = await fetchRenderedHtml(url);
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
