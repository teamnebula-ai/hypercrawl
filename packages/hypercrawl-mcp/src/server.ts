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
import { getBackend, type BackendId } from "@hypercrawl/core";
import { buildServerDeps, createServer, type ServerDeps } from "@hypercrawl/mcp-server";
import { llmEnabled } from "@hypercrawl/shared";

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
 * Whether Playwright's Chromium is actually installed. The default (playwright)
 * browser-driven tools (agent, crawl, generate, extract) need it; the bin warns
 * when it is missing so the user gets the one-line fix instead of a cryptic launch
 * failure. Kept as-is (Playwright-only) for backward compatibility; `enginesStatus`
 * reports both engines.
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

/** Per-engine install report (executablePath + whether the binary is on disk). */
export interface EngineStatus {
  engine: BackendId;
  installed: boolean;
  path: string;
}

/**
 * Install state of BOTH browser engines, reusing the chromiumStatus pattern
 * (resolve the engine's executablePath, then existsSync the binary). The
 * Puppeteer backend is opt-in (`backend: "puppeteer"` / HYPERCRAWL_BACKEND), so
 * doctor/status surface its install state too — Puppeteer's executablePath() may
 * throw or return "" when its Chromium isn't fetched, which getBackend(...) maps
 * to null and we report as not installed with the one-line fix shown by the bin.
 */
export function enginesStatus(): EngineStatus[] {
  return (["playwright", "puppeteer"] as const).map((engine) => {
    let path = "";
    try {
      path = getBackend(engine).executablePath() ?? "";
    } catch {
      path = "";
    }
    return { engine, installed: path ? existsSync(path) : false, path };
  });
}

/**
 * One stderr line about the LLM tools (agent, generate), or undefined. They are
 * off unless HYPERCRAWL_LLM=1: a default install with no model says nothing; an
 * install that set a model credential is told a key alone no longer enables them;
 * with the tools on, a missing model is warned about as before. A Hermes- or
 * Cursor-configured install has no Anthropic key on purpose and is not warned.
 */
export function llmStartupNotice(env: Env): string | undefined {
  const hermesConfigured =
    (env.HYPERCRAWL_LLM_PROVIDER === "hermes" || env.HYPERCRAWL_LLM_PROVIDER === "auto") && Boolean(env.HERMES_LLM_URL);
  const cursorConfigured = env.HYPERCRAWL_LLM_PROVIDER === "cursor";
  if (!llmEnabled(env)) {
    const anyModelSetting = Boolean(env.ANTHROPIC_API_KEY || env.HERMES_LLM_URL || env.HYPERCRAWL_LLM_PROVIDER || env.HYPERCRAWL_VISION_PROVIDER);
    return anyModelSetting
      ? "hypercrawl-mcp: a model setting is present but HYPERCRAWL_LLM is off, so the agent and generate " +
          "tools are disabled. Set HYPERCRAWL_LLM=1 to enable them."
      : undefined;
  }
  if (env.ANTHROPIC_API_KEY || hermesConfigured || cursorConfigured) return undefined;
  return (
    "hypercrawl-mcp: no model configured — the agent and generate tools need " +
    "ANTHROPIC_API_KEY, HYPERCRAWL_LLM_PROVIDER=hermes with HERMES_LLM_URL, or " +
    "HYPERCRAWL_LLM_PROVIDER=cursor with HYPERCRAWL_CURSOR_BIN and CURSOR_API_KEY."
  );
}
