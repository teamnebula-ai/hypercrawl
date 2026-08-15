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

import { Registry } from "@hypercrawl/registry";
import {
  fetchRenderedHtml,
  fetchWithEscalation,
  unblockerFetch as runUnblocker,
} from "@hypercrawl/core";
import { platformFetchHtml } from "@hypercrawl/platforms";
import { generateTemplate, resolveToolgenClient } from "@hypercrawl/toolgen";
import type { ServerDeps } from "./index.js";

type Env = Record<string, string | undefined>;

export interface BuildServerDepsOptions {
  /** Version string the server reports (caller owns its own source of truth). */
  version: string;
  /** Override the rendered-HTML fetcher (e.g. a session-seeded one). */
  fetchHtml?: ServerDeps["fetchHtml"];
  /** Override the registry (e.g. one bound to an ephemeral Postgres in tests). */
  registry?: Registry;
  /**
   * Tenant the server operates on. Defaults to HYPERCRAWL_TENANT_ID || 'local'.
   * P0: process-wide. TODO P1 — derive per-request from the authed context.
   */
  tenantId?: string;
  /** Override the tool generator. */
  generate?: ServerDeps["generate"];
  /** Provide a cookie source (the published server omits this; `serve` wires a bridge). */
  getCookies?: ServerDeps["getCookies"];
  authSave?: ServerDeps["authSave"];
  authList?: ServerDeps["authList"];
  doctor?: ServerDeps["doctor"];
  /** Inject a runAgent (tests); omitted -> createServer's real default. */
  runAgent?: ServerDeps["runAgent"];
}

/** Build the base ServerDeps, applying any caller overrides. */
export function buildServerDeps(env: Env, opts: BuildServerDepsOptions): ServerDeps {
  // Registry now lives on Postgres; the default Registry() lazily binds the
  // service db (DATABASE_URL is only required when the registry is actually
  // touched, not at construction).
  const registry = opts.registry ?? new Registry();
  // P0: a single tenant for the whole process, defaulted at the boundary.
  // TODO P1 — derive tenant from the authed api-key / Firebase context per request.
  const tenantId = opts.tenantId || env.HYPERCRAWL_TENANT_ID || "local";

  // Tiered fetcher: a per-domain specialist short-circuits the browser (LinkedIn ->
  // Apify); otherwise direct -> residential proxy (HYPERCRAWL_RESIDENTIAL_PROXY) ->
  // general managed unblocker (HYPERCRAWL_UNBLOCKER_*), each tried only when the prior
  // result looks blocked. Every new tier is inert without its credential, so the
  // common case is unchanged. An injected fetchHtml (tests) is used verbatim.
  const apifyToken = env.HYPERCRAWL_APIFY_TOKEN ?? env.APIFY_TOKEN;
  const unblockerProvider = env.HYPERCRAWL_UNBLOCKER_PROVIDER;
  const unblockerApiKey = env.HYPERCRAWL_UNBLOCKER_API_KEY ?? env.UNBLOCKER_API_KEY;
  const unblockerEndpoint = env.HYPERCRAWL_UNBLOCKER_ENDPOINT;
  const fetchHtml: ServerDeps["fetchHtml"] =
    opts.fetchHtml ??
    (async (u, fopts) => {
      const r = await fetchWithEscalation(u, {
        fetchHtml: (uu, proxy) => fetchRenderedHtml(uu, proxy ? { ...fopts, proxy } : fopts),
        env,
        specialistFetch: (uu) => platformFetchHtml(uu, { apifyToken }),
        unblockerFetch: (uu) =>
          runUnblocker(uu, {
            provider: unblockerProvider,
            apiKey: unblockerApiKey,
            endpoint: unblockerEndpoint,
          }),
      });
      return r.html;
    });

  // Resolve the template-gen client from env (defaults to Anthropic; Hermes/auto
  // only when HERMES_LLM_URL is set). Keep the "wire generate only when a client
  // exists" contract — no client (nothing configured) means no generate.
  const llm = resolveToolgenClient(env);
  const generate: ServerDeps["generate"] | undefined =
    opts.generate ?? (llm ? (input) => generateTemplate(input, llm) : undefined);

  return {
    fetchHtml,
    registry,
    tenantId,
    version: opts.version,
    ...(generate ? { generate } : {}),
    ...(opts.getCookies ? { getCookies: opts.getCookies } : {}),
    ...(opts.authSave ? { authSave: opts.authSave } : {}),
    ...(opts.authList ? { authList: opts.authList } : {}),
    ...(opts.doctor ? { doctor: opts.doctor } : {}),
    ...(opts.runAgent ? { runAgent: opts.runAgent } : {}),
  };
}
