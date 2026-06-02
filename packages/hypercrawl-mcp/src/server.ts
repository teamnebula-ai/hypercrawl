/**
 * hypercrawl-mcp — the installable MCP server.
 *
 * Wires the full HyperCrawl tool surface (agent, crawl, extract, generate,
 * tools, cookie_sync, status) for a local STDIO MCP server. This is the
 * distributable counterpart to `hypercrawl serve`: no GCP Secret Manager,
 * Firebase gate, or HTTP transport — just a self-contained stdio server an MCP
 * client launches via `npx -y hypercrawl-mcp`.
 */

import { existsSync } from "node:fs";
import { chromium } from "playwright";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createServer } from "@hypercrawl/mcp-server";
import { openDb, Registry } from "@hypercrawl/registry";
import { loadConfig } from "@hypercrawl/shared";
import { fetchRenderedHtml } from "@hypercrawl/core";
import { createAnthropicClient, generateTemplate } from "@hypercrawl/toolgen";

/** Published package version (kept in sync with package.json). */
export const VERSION = "0.2.0";

type Env = Record<string, string | undefined>;
/** The dependency bag createServer accepts; we inject a subset in tests. */
type ServerDeps = Parameters<typeof createServer>[0];

export interface BuildOpts {
  /** Inject partial deps (registry/fetchHtml/generate/runAgent) for tests. */
  deps?: Partial<ServerDeps>;
}

/**
 * Build the stdio MCP server with the full HyperCrawl tool surface. The agent
 * tool's runAgent defaults inside @hypercrawl/mcp-server (real model + Playwright
 * driver) unless an override is injected. cookie_sync degrades gracefully when no
 * bridge is wired (the published server omits it — use `hypercrawl serve` for the
 * Collector bridge).
 */
export function createStdioServer(env: Env = process.env, opts: BuildOpts = {}): McpServer {
  const cfg = loadConfig(env);
  const registry = opts.deps?.registry ?? new Registry(openDb(cfg.dbPath));
  const apiKey = env.ANTHROPIC_API_KEY;

  const fetchHtml: ServerDeps["fetchHtml"] =
    opts.deps?.fetchHtml ?? ((u, fopts) => fetchRenderedHtml(u, fopts));

  const generate: ServerDeps["generate"] | undefined =
    opts.deps?.generate ??
    (apiKey ? (input) => generateTemplate(input, createAnthropicClient(apiKey)) : undefined);

  return createServer({
    fetchHtml,
    registry,
    version: VERSION,
    ...(generate ? { generate } : {}),
    ...(opts.deps?.runAgent ? { runAgent: opts.deps.runAgent } : {}),
  });
}

/**
 * Whether Playwright's Chromium is actually installed. The browser-driven tools
 * (agent, crawl, generate, extract) need it; the bin warns when it is missing so
 * the user gets the one-line fix instead of a cryptic launch failure.
 */
export function chromiumStatus(): { installed: boolean; path: string } {
  let path = "";
  try {
    path = chromium.executablePath();
  } catch {
    path = "";
  }
  return { installed: path ? existsSync(path) : false, path };
}
