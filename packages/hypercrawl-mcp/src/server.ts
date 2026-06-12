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
import { buildServerDeps, createServer, type ServerDeps } from "@hypercrawl/mcp-server";

/** Published package version (kept in sync with package.json; a test guards drift). */
export const VERSION = "0.2.0";

type Env = Record<string, string | undefined>;

export interface BuildOpts {
  /** Inject partial deps (registry/fetchHtml/generate/runAgent) for tests. */
  deps?: Partial<ServerDeps>;
}

/**
 * Build the stdio MCP server with the full HyperCrawl tool surface. Wiring comes
 * from the shared buildServerDeps so this stays in lockstep with `hypercrawl
 * serve`. The agent tool's runAgent defaults inside @hypercrawl/mcp-server (real
 * model + Playwright driver) unless an override is injected. cookie_sync degrades
 * gracefully when no bridge is wired (the published server omits it — use
 * `hypercrawl serve` for the Collector bridge).
 */
export function createStdioServer(env: Env = process.env, opts: BuildOpts = {}): McpServer {
  return createServer(
    buildServerDeps(env, {
      version: VERSION,
      ...(opts.deps?.registry ? { registry: opts.deps.registry } : {}),
      ...(opts.deps?.tenantId ? { tenantId: opts.deps.tenantId } : {}),
      ...(opts.deps?.fetchHtml ? { fetchHtml: opts.deps.fetchHtml } : {}),
      ...(opts.deps?.generate ? { generate: opts.deps.generate } : {}),
      ...(opts.deps?.runAgent ? { runAgent: opts.deps.runAgent } : {}),
    }),
  );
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
