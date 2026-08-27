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
  crawlThrottleFromEnv,
  fetchWithEscalation,
  looksBlocked,
  solverFromEnv,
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
  // One escalation pass, exposed two ways. `fetchPage` keeps the escalation verdict
  // (blocked / which tier answered); `fetchHtml` is the lossy convenience wrapper the
  // rest of the server already uses. Callers that must distinguish "the engine blocked
  // us" from "there is genuinely nothing here" — search above all — need the verdict:
  // discarding it turns a captcha interstitial into an empty-but-successful result.
  // The captcha rung is wired only when a solver key is configured. Without a key
  // solverFromEnv returns null, so the rung stays absent and the waterfall is
  // unchanged (no wasted work, no accidental paid solves). When present, a blocked
  // page carrying a solvable captcha widget is re-fetched with solving enabled.
  const captchaSolverConfigured = solverFromEnv(env) !== null;
  // One throttle for the whole server, shared by every escalation. The ladder
  // fires precisely because a host just signalled it is unhappy, so its rungs
  // are the requests that most need pacing — and they must share per-host state
  // with each other, or four rungs each "wait" against an empty map and none of
  // them actually waits.
  const escalationThrottle = crawlThrottleFromEnv(env);
  const escalatePage: NonNullable<ServerDeps["fetchPage"]> = async (u, fopts) => {
    const r = await fetchWithEscalation(u, {
      ...(escalationThrottle ? { throttle: escalationThrottle } : {}),
      onRungError: (rung, error) => {
        // A failing rung is otherwise indistinguishable from an absent one: a
        // wrong solver key makes every blocked page try, fail and fall through
        // in silence, so the rung is dead and nothing says so.
        console.warn(
          `[hypercrawl] escalation rung "${rung}" failed for ${u}: ` +
            (error instanceof Error ? error.message : String(error)),
        );
      },
      fetchHtml: (uu, proxy) => fetchRenderedHtml(uu, proxy ? { ...fopts, proxy } : fopts),
      env,
      specialistFetch: (uu) => platformFetchHtml(uu, { apifyToken }),
      unblockerFetch: (uu) =>
        runUnblocker(uu, {
          provider: unblockerProvider,
          apiKey: unblockerApiKey,
          endpoint: unblockerEndpoint,
        }),
      ...(captchaSolverConfigured
        ? {
            // No .catch here: fetchWithEscalation's rung wrapper reports the
            // failure through onRungError and then falls through, so a dead
            // solver is visible instead of silent.
            captchaFetch: (uu: string) =>
              fetchRenderedHtml(uu, { ...fopts, solveCaptcha: true }),
          }
        : {}),
    });
    return { html: r.html, blocked: r.blocked, ...(r.via ? { via: r.via } : {}) };
  };

  // An injected fetchHtml (tests, session-seeded fetchers) is used verbatim, and must
  // also back fetchPage so the two never disagree about what a given URL returns. The
  // injected path has no escalation ladder to report, so its verdict comes from the same
  // block heuristic the ladder itself gates on.
  const injected = opts.fetchHtml;
  const fetchPage: NonNullable<ServerDeps["fetchPage"]> = injected
    ? async (u, fopts) => {
        const html = await injected(u, fopts);
        return { html, blocked: looksBlocked(html), via: "direct" as const };
      }
    : escalatePage;
  const fetchHtml: ServerDeps["fetchHtml"] =
    injected ?? (async (u, fopts) => (await fetchPage(u, fopts)).html);

  // Resolve the template-gen client from env (defaults to Anthropic; Hermes/auto
  // only when HERMES_LLM_URL is set). Keep the "wire generate only when a client
  // exists" contract — no client (nothing configured) means no generate.
  const llm = resolveToolgenClient(env);
  const generate: ServerDeps["generate"] | undefined =
    opts.generate ?? (llm ? (input) => generateTemplate(input, llm) : undefined);

  return {
    fetchHtml,
    fetchPage,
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
