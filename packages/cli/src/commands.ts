import { existsSync } from "node:fs";
import { fetchRenderedHtml, htmlToMarkdown } from "@hypercrawl/core";
import { openDb, Registry } from "@hypercrawl/registry";
import { loadConfig } from "@hypercrawl/shared";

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
  return lines.length ? lines.join("\n") : "No tools in registry. Run `hypercrawl generate <url>` (Phase 2) or `import`.";
}

export function importCmd(env: Env, srcPath: string): string {
  const cfg = loadConfig(env);
  const reg = new Registry(openDb(cfg.dbPath));
  const n = reg.importLegacy(srcPath);
  return `Imported ${n} templates from ${srcPath} into ${cfg.dbPath}.`;
}
