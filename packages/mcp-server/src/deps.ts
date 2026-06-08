/**
 * buildServerDeps — the single source of the MCP server's default wiring.
 *
 * Both entrypoints that stand up a HyperCrawl MCP server — the `hypercrawl serve`
 * CLI and the published `hypercrawl-mcp` bin — need the same base ServerDeps:
 * a registry opened at the configured dataDir, a rendered-HTML fetcher, and a
 * generate() that's wired only when an Anthropic key is present. This factory
 * builds that base once so the two callers don't drift; each may override any
 * field (e.g. `serve` swaps in a GCP-session-seeded fetchHtml + a bridge-backed
 * getCookies). runAgent defaults inside createServer when omitted.
 */

import { openDb, Registry } from "@hypercrawl/registry";
import { loadConfig } from "@hypercrawl/shared";
import { fetchRenderedHtml, fetchWithEscalation } from "@hypercrawl/core";
import { createAnthropicClient, generateTemplate } from "@hypercrawl/toolgen";
import type { ServerDeps } from "./index.js";

type Env = Record<string, string | undefined>;

export interface BuildServerDepsOptions {
  /** Version string the server reports (caller owns its own source of truth). */
  version: string;
  /** Override the rendered-HTML fetcher (e.g. a session-seeded one). */
  fetchHtml?: ServerDeps["fetchHtml"];
  /** Override the registry (e.g. an in-memory one in tests). */
  registry?: Registry;
  /** Override the tool generator. */
  generate?: ServerDeps["generate"];
  /** Provide a cookie source (the published server omits this; `serve` wires a bridge). */
  getCookies?: ServerDeps["getCookies"];
  /** Inject a runAgent (tests); omitted -> createServer's real default. */
  runAgent?: ServerDeps["runAgent"];
}

/** Build the base ServerDeps, applying any caller overrides. */
export function buildServerDeps(env: Env, opts: BuildServerDepsOptions): ServerDeps {
  const cfg = loadConfig(env);
  const registry = opts.registry ?? new Registry(openDb(cfg.dbPath));
  const apiKey = env.ANTHROPIC_API_KEY;

  // Production fetcher: direct first, then escalate ONCE through the residential proxy
  // (HYPERCRAWL_RESIDENTIAL_PROXY) only when the direct result looks blocked. An injected
  // fetchHtml (tests) is used verbatim — no escalation wrapping.
  const fetchHtml: ServerDeps["fetchHtml"] =
    opts.fetchHtml ??
    (async (u, fopts) => {
      const r = await fetchWithEscalation(u, {
        fetchHtml: (uu, proxy) => fetchRenderedHtml(uu, proxy ? { ...fopts, proxy } : fopts),
        env,
      });
      return r.html;
    });

  const generate: ServerDeps["generate"] | undefined =
    opts.generate ??
    (apiKey ? (input) => generateTemplate(input, createAnthropicClient(apiKey)) : undefined);

  return {
    fetchHtml,
    registry,
    version: opts.version,
    ...(generate ? { generate } : {}),
    ...(opts.getCookies ? { getCookies: opts.getCookies } : {}),
    ...(opts.runAgent ? { runAgent: opts.runAgent } : {}),
  };
}
