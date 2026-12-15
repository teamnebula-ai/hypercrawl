/**
 * The public MCP tool surface: which tools a server lists, under which names.
 *
 * Every capability still registers its own tool (the "legacy" name, e.g.
 * hypercrawl_browser_click). createServer captures those registrations, then
 * {@link applyToolsets} decides what is listed:
 *
 * - The default `verbs` toolset lists the 8 verbs (read, data, act, find,
 *   session, watch, runs, status; verbs.ts) plus hypercrawl_linkedin_read. Each
 *   verb is a FACADE that routes one `action`/`mode` argument to a captured
 *   legacy handler.
 * - `core` (selectable) lists the older ~10 facades (hypercrawl_browser covers
 *   the 17 hypercrawl_browser_* tools).
 * - `legacy` lists every Phase 1 name, for one release.
 * - Every other toolset lists legacy names. Those names are aliases of a facade
 *   action and are registered only when their toolset is enabled.
 * - `all` lists everything: every Phase 1 name plus the facades.
 *
 * A facade never trusts its own (loose, short) schema: the routed arguments are
 * re-validated with the target's registered schema, so URL egress checks, strict
 * objects and enums apply exactly as when the legacy tool is called directly.
 *
 * Select with HYPERCRAWL_TOOLSETS (comma list of toolset names or exact tool
 * names; `all` restores everything; unknown names warn on stderr).
 */
import { z, type ZodRawShape } from "zod";
import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { VERB_FACADES, VERB_NAMES } from "./verbs.js";

interface ToolConfig {
  title?: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: Record<string, unknown>;
}
type ToolHandler = (args: Record<string, unknown>, extra: unknown) => unknown;

interface CapturedTool {
  config: ToolConfig;
  handler: ToolHandler;
  registered: RegisteredTool;
}

export interface ToolCatalog {
  tools: Map<string, CapturedTool>;
}

/**
 * Record every registerTool call on this server instance. Registration itself
 * is unchanged, so the legacy tools behave exactly as before until
 * applyToolsets removes the ones the selection does not list.
 */
export function captureToolRegistrations(server: McpServer): ToolCatalog {
  const catalog: ToolCatalog = { tools: new Map() };
  const register = server.registerTool.bind(server) as unknown as (
    name: string, config: ToolConfig, cb: ToolHandler,
  ) => RegisteredTool;
  (server as unknown as { registerTool: unknown }).registerTool = (name: string, config: ToolConfig, cb: ToolHandler) => {
    const registered = register(name, config, cb);
    catalog.tools.set(name, { config, handler: cb, registered });
    return registered;
  };
  return catalog;
}

/* ------------------------------------------------------------------------ */
/* Facades                                                                  */
/* ------------------------------------------------------------------------ */

export type Route = { tool: string; args: Record<string, unknown> } | { error: string };

export interface Facade {
  name: string;
  description: string;
  /** Loose public schema. Multiplexed facades get `action` added from `actions`. */
  shape: ZodRawShape;
  /** action value -> legacy tool name (multiplexed facades). */
  actions?: Record<string, string>;
  /** First action when `action` is omitted (keeps old single-purpose callers working). */
  defaultAction?: string;
  /**
   * Custom router. Mode-style facades must return a Route; multiplexed facades
   * may return undefined to fall back to the `actions` map.
   */
  route?: (args: Record<string, unknown>) => Route | undefined;
  /** Legacy tools this facade can reach (a facade with none available is not listed). */
  targets: string[];
  annotations?: ToolConfig["annotations"];
  /** Accept unlisted keys and forward them (for hidden options such as crawl budgetMs). */
  passthrough?: boolean;
  /**
   * Keys a strict facade (the verbs) accepts without listing them, and forwards (e.g. read's
   * budgetMs, a hidden crawl option). Every other key outside the shape is refused.
   */
  hiddenArgs?: string[];
  /**
   * Every tool an action may route to, when the router picks among several
   * (e.g. session list -> auth/account/browser list). The action is offered when
   * any of them is registered. Defaults to `[actions[action]]`.
   */
  actionTargets?: Record<string, string[]>;
  /** Target keys the router sets itself (not part of the public shape), per target. */
  injects?: Record<string, string[]>;
  /** Wraps the routed call (verb-level rules such as act's confirm and idempotency key). */
  invoke?: (args: Record<string, unknown>, run: () => Promise<unknown>) => Promise<unknown>;
  /**
   * Keys and description added only while an opt-in feature flag is on (read when the
   * toolsets are applied). Returns undefined when off, so the listed schema is unchanged.
   */
  flagged?: () => { shape: ZodRawShape; description?: string; actions?: Record<string, string> } | undefined;
}

/** A facade's actions, plus any an opt-in flag adds (unchanged when the flag is off). */
function actionsOf(facade: Facade): Record<string, string> | undefined {
  const extra = facade.flagged?.()?.actions;
  return extra && facade.actions ? { ...facade.actions, ...extra } : facade.actions;
}

const str = (d?: string) => (d ? z.string().describe(d) : z.string()).optional();
const num = (d?: string) => (d ? z.number().describe(d) : z.number()).optional();
const bool = (d?: string) => (d ? z.boolean().describe(d) : z.boolean()).optional();
const backend = z.enum(["playwright", "puppeteer"]).optional();
const strings = (d?: string) => (d ? z.array(z.string()).describe(d) : z.array(z.string())).optional();
const record = (d?: string) => (d ? z.record(z.string(), z.unknown()).describe(d) : z.record(z.string(), z.unknown())).optional();

const BROWSER_ACTIONS = [
  "open", "close", "list", "navigate", "click", "type", "upload", "select", "scroll", "key",
  "screenshot", "read_page", "download", "tab_open", "tab_list", "tab_close", "evaluate",
] as const;

const crawlSiteKeys = [
  "maxPages", "maxDepth", "sameOrigin", "includePaths", "excludePaths", "respectRobots", "concurrency",
  "fetchMode", "intent", "needle", "maxUsd", "maxSlotSeconds", "previousHashes", "track", "trackAs",
];

const omit = (args: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(Object.entries(args).filter(([k]) => !keys.includes(k)));

export const FACADES: Facade[] = [
  {
    name: "hypercrawl_crawl",
    description:
      "Read web pages as markdown. mode=page (default): one page, fetched plainly first and rendered only when needed (fetchFirst=false always renders); actions drive it first, " +
      "includeData adds embedded JSON. mode=public: anonymous HTTP GET only. mode=site: crawl many " +
      "pages (intent=data runs acquire per page; track=true diffs against the last crawl). mode=map: URLs only.",
    shape: {
      url: z.string(),
      mode: z.enum(["page", "public", "site", "map"]).optional(),
      format: z.enum(["markdown", "html"]).optional(),
      waitUntil: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
      actions: z.array(z.record(z.string(), z.unknown())).optional()
        .describe("page: [{type:click|fill|waitForSelector, selector, value?} | {type:waitForTimeout, ms}]"),
      includeData: bool(),
      backend,
      headless: bool(),
      fetchFirst: bool(),
      public: bool("page: same as mode=public"),
      maxPages: num("site/map: default 50"),
      maxDepth: num(),
      sameOrigin: bool(),
      includePaths: strings("Path prefixes, or anchored globs with *"),
      excludePaths: strings(),
      respectRobots: bool(),
      concurrency: num(),
      fetchMode: z.enum(["browser", "public-http-first"]).optional(),
      intent: z.enum(["markdown", "data"]).optional(),
      needle: str("intent=data: substring expected in the data"),
      maxUsd: num("intent=data: total budget"),
      maxSlotSeconds: num(),
      previousHashes: z.record(z.string(), z.string()).optional(),
      track: bool(),
      trackAs: str(),
    },
    route: (args) => {
      const mode = (args.mode as string | undefined) ?? "page";
      const rest = omit(args, ["mode"]);
      if (mode === "public") return { tool: "hypercrawl_crawl_public", args: { url: rest.url } };
      if (mode === "site") return { tool: "hypercrawl_crawl_site", args: rest };
      if (mode === "map") return { tool: "hypercrawl_map", args: rest };
      return { tool: "hypercrawl_crawl", args: omit(rest, crawlSiteKeys) };
    },
    targets: ["hypercrawl_crawl", "hypercrawl_crawl_public", "hypercrawl_crawl_site", "hypercrawl_map"],
    passthrough: true,
  },
  {
    name: "hypercrawl_acquire",
    description:
      "Get a page's data by climbing the full ladder (data waterfall, learned tool, DOM agent, vision, " +
      "specialist) until a rung returns real data. Bounded by maxUsd/maxSlotSeconds. Returns data, tier, " +
      "cost and per-rung attempts; blocked=true when nothing worked.",
    shape: {
      url: z.string(), needle: str("Substring expected in the data"),
      maxUsd: num(), maxSlotSeconds: num(), backend, headless: bool(), fetchFirst: bool("false renders without the plain fetch first"),
    },
    targets: ["hypercrawl_acquire"],
  },
  {
    name: "hypercrawl_extract",
    description:
      "Generated site tools. action=run (default): run tool on url. generate: make tools for url's site " +
      "with the LLM (public=true: anonymous HTTP only). list, get, rename, delete manage the registry.",
    shape: {
      url: str(), domain: str(), tool: str(), url_pattern: str(), new_name: str(),
      public: bool("generate: anonymous HTTP fetch only"), backend, headless: bool(),
    },
    actions: {
      run: "hypercrawl_extract", generate: "hypercrawl_generate", list: "hypercrawl_tools",
      get: "hypercrawl_tool_get", rename: "hypercrawl_tool_rename", delete: "hypercrawl_tool_delete",
    },
    defaultAction: "run",
    route: (args) =>
      args.action === "generate" && args.public === true
        ? { tool: "hypercrawl_generate_public", args: { url: args.url } }
        : undefined,
    targets: [
      "hypercrawl_extract", "hypercrawl_generate", "hypercrawl_generate_public", "hypercrawl_tools",
      "hypercrawl_tool_get", "hypercrawl_tool_rename", "hypercrawl_tool_delete",
    ],
  },
  {
    name: "hypercrawl_agent",
    description:
      "Let an LLM drive a browser toward a goal from url, within allowDomains and maxSteps/maxUsd. " +
      "driver=dom (default, supports schema/allowActions) or vision (screenshots, for canvas-like UIs). " +
      "snapshot=aria reads pages as a compact accessibility tree with refs (dom driver).",
    shape: {
      url: z.string(), goal: z.string(), driver: z.enum(["dom", "vision"]).optional(),
      schema: record("JSON schema for the returned data"), allowDomains: strings(), allowActions: strings(),
      maxSteps: num(), maxUsd: num(), backend, headless: bool(), snapshot: z.enum(["aria", "dom"]).optional(),
    },
    targets: ["hypercrawl_agent"],
  },
  {
    name: "hypercrawl_search",
    description:
      "Web search. Returns {results:[{url,title,snippet}], count}; blocked=true when the engine served a " +
      "challenge. Falls back across engines. scrape=true also returns each result as markdown.",
    shape: {
      query: z.string(), context: str("Disambiguation hint, max 2000 chars"),
      provider: z.enum(["duckduckgo", "bing", "brave", "searxng", "serper"]).optional(),
      searxngBaseUrl: str(), maxResults: num(), maxAttempts: num(), scrape: bool(),
      backend: z.literal("playwright").optional(), headless: bool(),
    },
    targets: ["hypercrawl_search"],
  },
  {
    name: "hypercrawl_platform",
    description:
      "Structured records from a supported platform (reddit, x, instagram, ...) by capability, e.g. " +
      "{platform:'reddit', capability:'search', input:{q}}; or pass url. LinkedIn: hypercrawl_linkedin_read.",
    shape: {
      platform: z.string(),
      capability: z.enum(["profile", "posts", "events", "guests", "search", "comments", "company", "followers"]),
      input: record(), url: str(), limit: num(), purpose: str("Why; on X, say if you need older history"),
    },
    targets: ["hypercrawl_platform"],
  },
  {
    name: "hypercrawl_auth",
    description:
      "Saved logins. save (domain; sessionId = capture from an open browser), list, delete, cookies " +
      "(check access, no values). login_start (platform, label) returns a liveUrl for a person to log in; " +
      "login_status. account_save, account_list, account_verify, account_remove manage the account pool.",
    shape: {
      domain: str(), sessionId: str(), platform: str(), label: str(), proxy: str(), loginId: str(),
    },
    actions: {
      save: "hypercrawl_auth_save", list: "hypercrawl_auth_list", delete: "hypercrawl_auth_delete",
      cookies: "hypercrawl_cookie_sync", login_start: "hypercrawl_auth_login_start",
      login_status: "hypercrawl_auth_login_status", account_save: "hypercrawl_account_save",
      account_list: "hypercrawl_account_list", account_verify: "hypercrawl_account_verify",
      account_remove: "hypercrawl_account_remove",
    },
    targets: [
      "hypercrawl_auth_save", "hypercrawl_auth_list", "hypercrawl_auth_delete", "hypercrawl_cookie_sync",
      "hypercrawl_auth_login_start", "hypercrawl_auth_login_status", "hypercrawl_account_save",
      "hypercrawl_account_list", "hypercrawl_account_verify", "hypercrawl_account_remove",
    ],
  },
  {
    name: "hypercrawl_browser",
    description:
      "Drive a persistent browser session. open returns sessionId (url; authDomain or storageState for " +
      "a login); every other action takes it. read_page lists elements with refs for click/type. " +
      "Sessions are capped and idle-swept: close when done.",
    shape: {
      sessionId: str(), url: str(),
      waitUntil: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
      ref: str("From read_page"), selector: str(), role: str(), text: str(), x: num(), y: num(),
      clear: bool("type: false appends keystrokes"), submit: bool(), value: str("select"), key: str("e.g. Enter"),
      direction: z.enum(["up", "down"]).optional(), amount: num(), paths: strings("upload: absolute paths"),
      filename: str(), index: num("tab_close"), headless: bool(), proxy: str(), authDomain: str(),
      storageState: record(), script: str("evaluate"), arg: z.unknown().optional(),
    },
    actions: Object.fromEntries(BROWSER_ACTIONS.map((a) => [a, `hypercrawl_browser_${a}`])),
    targets: BROWSER_ACTIONS.map((a) => `hypercrawl_browser_${a}`),
  },
  {
    name: "hypercrawl_runs",
    description:
      "Async runs. start (kind, input) enqueues; get (runId) reads status; list (status, limit); " +
      "dataset (datasetId, limit, offset) reads results.",
    shape: {
      kind: str(), input: record(), runId: str(),
      status: z.enum(["queued", "running", "succeeded", "failed"]).optional(),
      limit: num(), datasetId: str(), offset: num(),
    },
    actions: {
      start: "hypercrawl_run", get: "hypercrawl_run_get", list: "hypercrawl_run_list", dataset: "hypercrawl_dataset_get",
    },
    targets: ["hypercrawl_run", "hypercrawl_run_get", "hypercrawl_run_list", "hypercrawl_dataset_get"],
  },
  // The verbs (hypercrawl_data replaces the older data facade: an action-free call is unchanged).
  ...VERB_FACADES,
];

/* ------------------------------------------------------------------------ */
/* Scopes                                                                   */
/* ------------------------------------------------------------------------ */

/** Coarse API-key scope a tool call needs. Independent: `admin` does not imply `run`. */
export type ToolScope = "read" | "run" | "admin";

/**
 * The EXPLICIT scope of every registered tool (the "legacy" names). This table is
 * the single source of truth the HTTP auth gate reads (`requiredToolScope` in
 * cli/src/auth-gate.ts): there is no name-pattern fallback, and a tool missing
 * here is treated as unknown and requires `admin` (fail closed). A test asserts
 * every tool listed with HYPERCRAWL_TOOLSETS=all has an entry.
 *
 *   read  — only reads tenant state (no browser, no spend, no mutation)
 *   run   — drives a browser / network / LLM, spends budget, or mutates crawl
 *           artifacts (runs, schedules, generated tools, tracking)
 *   admin — manages credentials, logins, the account pool or subscriptions
 *
 * Facade scopes are not listed: a facade call takes the scope of the tool its
 * action/mode routes to ({@link toolScope}), so the two can never disagree.
 */
export const TOOL_SCOPES: Readonly<Record<string, ToolScope>> = {
  // crawl / data
  hypercrawl_crawl: "run",
  hypercrawl_crawl_public: "run",
  hypercrawl_crawl_site: "run",
  hypercrawl_map: "run",
  hypercrawl_data: "run",
  hypercrawl_acquire: "run",
  hypercrawl_search: "run",
  hypercrawl_platform: "run",
  hypercrawl_linkedin_read: "run",
  // generated tools (registry)
  hypercrawl_extract: "run",
  hypercrawl_generate: "run",
  hypercrawl_generate_public: "run",
  hypercrawl_tools: "read",
  hypercrawl_tool_get: "read",
  hypercrawl_tool_rename: "run",
  hypercrawl_tool_delete: "run",
  // analysis / agents
  hypercrawl_analyze: "run",
  hypercrawl_quality: "read",
  hypercrawl_agent: "run",
  hypercrawl_apply: "run",
  hypercrawl_script_run: "run",
  hypercrawl_script_list: "read",
  // browser sessions
  ...Object.fromEntries(
    BROWSER_ACTIONS.map((a) => [`hypercrawl_browser_${a}`, a === "list" || a === "tab_list" ? "read" : "run"] as const),
  ),
  // HYPERCRAWL_SNAPSHOT (experimental; registered only with the flag on)
  hypercrawl_crawl_snapshot: "run",
  hypercrawl_browser_observe: "run",
  hypercrawl_browser_step: "run",
  // logins and the account pool
  hypercrawl_auth_save: "admin",
  hypercrawl_auth_list: "read",
  hypercrawl_auth_delete: "admin",
  hypercrawl_cookie_sync: "admin",
  hypercrawl_auth_login_start: "admin",
  hypercrawl_auth_login_status: "read",
  hypercrawl_account_save: "admin",
  hypercrawl_account_list: "read",
  hypercrawl_account_verify: "admin",
  hypercrawl_account_remove: "admin",
  // async runs
  hypercrawl_run: "run",
  hypercrawl_run_get: "read",
  hypercrawl_run_list: "read",
  hypercrawl_dataset_get: "read",
  // schedules
  hypercrawl_schedule_create: "run",
  hypercrawl_schedule_list: "read",
  hypercrawl_schedule_set_enabled: "run",
  hypercrawl_schedule_delete: "run",
  // webhooks (subscriptions: admin, even to list)
  hypercrawl_webhook_create: "admin",
  hypercrawl_webhook_list: "admin",
  hypercrawl_webhook_set_enabled: "admin",
  hypercrawl_webhook_delete: "admin",
  // change tracking
  hypercrawl_track_list: "read",
  hypercrawl_track_get: "read",
  hypercrawl_track_delete: "run",
  // ops
  hypercrawl_status: "read",
  hypercrawl_setup: "admin",
  hypercrawl_metrics: "read",
  hypercrawl_events: "read",
  hypercrawl_speed: "read",
};

const SCOPE_RANK: Record<ToolScope, number> = { read: 0, run: 1, admin: 2 };

/**
 * The legacy tool a facade call routes to, exactly as the facade handler routes
 * it (same default action and router); undefined when the action is missing or
 * unknown (the handler would refuse the call).
 */
export function facadeRouteTarget(facade: Facade, args: Record<string, unknown>): string | undefined {
  const r = resolveRoute(facade, args);
  return r && "tool" in r ? r.tool : undefined;
}

/** The scope each action of a multiplexed facade needs (the routed tool's scope). */
export function facadeActionScopes(facade: Facade): Record<string, ToolScope | undefined> {
  return Object.fromEntries(
    Object.keys(actionsOf(facade) ?? {}).map((action) => {
      const target = facadeRouteTarget(facade, { action });
      return [action, target ? TOOL_SCOPES[target] : undefined];
    }),
  );
}

const FACADE_BY_NAME = new Map(FACADES.map((f) => [f.name, f]));

/**
 * Scope one tool call needs, from explicit metadata only. Facades resolve their
 * action/mode to the routed tool; a facade call whose action is missing or
 * unknown needs the HIGHEST scope among its targets (it will be refused anyway).
 * Returns undefined for a name with no metadata — callers must fail closed.
 */
export function toolScope(name: string, args?: unknown): ToolScope | undefined {
  const facade = FACADE_BY_NAME.get(name);
  if (!facade) return Object.hasOwn(TOOL_SCOPES, name) ? TOOL_SCOPES[name] : undefined;
  const a = typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  const target = facadeRouteTarget(facade, a);
  if (target) return Object.hasOwn(TOOL_SCOPES, target) ? TOOL_SCOPES[target] : undefined;
  let max: ToolScope | undefined;
  for (const t of facade.targets) {
    const s = Object.hasOwn(TOOL_SCOPES, t) ? TOOL_SCOPES[t] : undefined;
    if (!s) return undefined;
    if (!max || SCOPE_RANK[s] > SCOPE_RANK[max]) max = s;
  }
  return max;
}

/* ------------------------------------------------------------------------ */
/* Toolsets                                                                 */
/* ------------------------------------------------------------------------ */

export const DEFAULT_TOOLSETS = ["verbs"] as const;

const LEGACY_TOOLSETS = [
  "crawl", "browser", "auth", "platforms", "registry", "analyze", "agent", "runs", "schedules", "webhooks", "track", "ops", "research",
];

/** Toolset name -> tool names it lists. `verbs` is the default surface. */
export const TOOLSETS: Record<string, readonly string[]> = {
  // hypercrawl_linkedin_read keeps its own name: the Collector gateway intercepts it by name.
  verbs: [
    "hypercrawl_read", "hypercrawl_data", "hypercrawl_act", "hypercrawl_find", "hypercrawl_session",
    "hypercrawl_watch", "hypercrawl_runs", "hypercrawl_status", "hypercrawl_linkedin_read",
  ],
  core: [
    "hypercrawl_crawl", "hypercrawl_data", "hypercrawl_acquire", "hypercrawl_extract", "hypercrawl_agent",
    "hypercrawl_search", "hypercrawl_platform", "hypercrawl_auth", "hypercrawl_browser", "hypercrawl_runs",
    "hypercrawl_linkedin_read",
  ],
  crawl: [
    "hypercrawl_crawl", "hypercrawl_crawl_public", "hypercrawl_crawl_site", "hypercrawl_map",
    "hypercrawl_data", "hypercrawl_acquire",
  ],
  browser: [...BROWSER_ACTIONS.map((a) => `hypercrawl_browser_${a}`)],
  auth: FACADES.find((f) => f.name === "hypercrawl_auth")!.targets,
  platforms: ["hypercrawl_platform", "hypercrawl_linkedin_read"],
  registry: [
    "hypercrawl_extract", "hypercrawl_generate", "hypercrawl_generate_public", "hypercrawl_tools",
    "hypercrawl_tool_get", "hypercrawl_tool_rename", "hypercrawl_tool_delete",
  ],
  analyze: ["hypercrawl_analyze", "hypercrawl_quality"],
  agent: ["hypercrawl_agent", "hypercrawl_apply"],
  runs: ["hypercrawl_run", "hypercrawl_run_get", "hypercrawl_run_list", "hypercrawl_dataset_get"],
  schedules: ["hypercrawl_schedule_create", "hypercrawl_schedule_list", "hypercrawl_schedule_set_enabled", "hypercrawl_schedule_delete"],
  webhooks: ["hypercrawl_webhook_create", "hypercrawl_webhook_list", "hypercrawl_webhook_set_enabled", "hypercrawl_webhook_delete"],
  track: ["hypercrawl_track_list", "hypercrawl_track_get", "hypercrawl_track_delete"],
  ops: ["hypercrawl_status", "hypercrawl_setup", "hypercrawl_metrics", "hypercrawl_events", "hypercrawl_speed"],
  /** Registry housekeeping (rename/delete learned tools): operator work, not an agent verb. */
  admin: ["hypercrawl_tool_rename", "hypercrawl_tool_delete"],
  /** Exact names that scoped research API keys may call (see cli mcp-research-scope.ts). */
  research: ["hypercrawl_crawl_public", "hypercrawl_crawl_site", "hypercrawl_search", "hypercrawl_generate_public", "hypercrawl_tools"],
};
/** Every Phase 1 name, for one release (`HYPERCRAWL_TOOLSETS=legacy`). */
TOOLSETS.legacy = [...new Set(LEGACY_TOOLSETS.flatMap((k) => TOOLSETS[k]!))];

/**
 * Shorter public descriptions for verbose legacy tools. The registering code
 * keeps its full text as documentation; this is what tools/list shows.
 */
export const DESCRIPTION_OVERRIDES: Record<string, string> = {
  hypercrawl_crawl_site:
    "Crawl a site from url (scope like hypercrawl_map). intent=markdown (default) returns each page's markdown; " +
    "intent=data runs acquire per page within a total maxUsd/maxSlotSeconds. previousHashes or track=true " +
    "classify pages new/unchanged/changed. Returns {pages, count, stoppedReason, removed?, tracking?}.",
  hypercrawl_map: "Discover a site's URLs (sitemap, then links; same-origin by default). Returns {urls, count, stoppedReason}.",
  hypercrawl_linkedin_read:
    "Read a LinkedIn page (feed, profile, company, people search, jobs) through the Collector or the tenant's " +
    "server profile. Profiles add connectionsUrl; people search adds people[]; job pages add job.",
  hypercrawl_account_save: "Enroll a logged-in Collector session into the per-platform account pool, pinned to a sticky proxy.",
  hypercrawl_auth_login_start:
    "Start a guided login: returns a private liveUrl (10 min) where a person logs in on a server browser; " +
    "the session is saved to the account pool. Poll hypercrawl_auth_login_status.",
  hypercrawl_auth_save: "Store the logged-in session for a domain (from the Collector, or from an open browser with sessionId).",
  hypercrawl_auth_list: "List stored sessions: account, saved time, and failedAt when a crawl last hit a login page.",
  hypercrawl_cookie_sync: "Check cookie access for a domain (Collector first, else stored session age). Never returns values.",
  hypercrawl_account_verify: "Live-check a pooled account's session and record its health.",
  hypercrawl_apply:
    "Fill a web form from profile {fields, answers?}. Dry-run by default: returns a preview and does NOT submit. " +
    "Submits only with confirm:true.",
  hypercrawl_events: "Recent acquisition records (url, rung, outcome, cost) and session.saved notices.",
  hypercrawl_quality: "Score a generated tool's extraction quality on a page.",
  hypercrawl_speed: "Slot-second percentiles per ladder rung across retained acquisitions.",
  hypercrawl_setup: "Report which capabilities are configured and which lack a credential.",
  hypercrawl_generate_public:
    "Generate extract tools from one anonymous public page (bounded HTTP GET, LLM) and save them to the registry.",
  hypercrawl_crawl_public: "Read one anonymous public page as markdown with a bounded HTTP GET (no browser, no sessions).",
  hypercrawl_browser_open:
    "Open a persistent browser session; returns sessionId for the other hypercrawl_browser_* tools. " +
    "url, authDomain (stored login) or storageState (inline). Close when done.",
  hypercrawl_browser_type: "Type text into an element (replaces the value; clear:false appends keystrokes). submit presses Enter.",
  hypercrawl_browser_upload:
    'Attach files to an <input type="file"> (selector). Paths must be absolute and inside HYPERCRAWL_UPLOAD_ROOT.',
  hypercrawl_browser_read_page: "List the page's interactive elements with stable refs for click/type.",
};

export interface ToolsetSelection {
  /** Tool names to list. */
  names: Set<string>;
  /** Requested entries that are neither a toolset nor a tool name. */
  unknown: string[];
  all: boolean;
}

/** Parse a HYPERCRAWL_TOOLSETS value. Empty or unset means the default (`verbs`). */
export function parseToolsets(value: string | undefined): ToolsetSelection {
  const entries = (value ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const requested = entries.length > 0 ? entries : [...DEFAULT_TOOLSETS];
  const names = new Set<string>();
  const unknown: string[] = [];
  let all = false;
  for (const entry of requested) {
    if (entry === "all") {
      all = true;
      continue;
    }
    const set = entry === "default" ? TOOLSETS[DEFAULT_TOOLSETS[0]] : TOOLSETS[entry];
    if (set) for (const n of set) names.add(n);
    else if (entry.startsWith("hypercrawl_")) names.add(entry);
    else unknown.push(entry);
  }
  return { names, unknown, all };
}

const warned = new Set<string>();

function warnUnknown(selection: ToolsetSelection, catalog: ToolCatalog): void {
  const facadeNames = new Set(FACADES.map((f) => f.name));
  const missing = [
    ...selection.unknown,
    ...[...selection.names].filter((n) => !TOOLSET_MEMBERS.has(n) && !catalog.tools.has(n) && !facadeNames.has(n)),
  ];
  for (const name of missing) {
    if (warned.has(name)) continue;
    warned.add(name);
    console.error(
      `hypercrawl: HYPERCRAWL_TOOLSETS: unknown toolset or tool "${name}" ignored. ` +
        `Toolsets: all, ${Object.keys(TOOLSETS).join(", ")}.`,
    );
  }
}

const TOOLSET_MEMBERS = new Set(Object.values(TOOLSETS).flat());

/* ------------------------------------------------------------------------ */
/* Application                                                              */
/* ------------------------------------------------------------------------ */

const errorResult = (text: string) => ({ isError: true as const, content: [{ type: "text" as const, text }] });

/**
 * The verbs refuse arguments they do not declare instead of dropping them, so a misspelt or
 * misplaced key (e.g. `query` on read) is reported, not silently ignored. Legacy tool names
 * and the older `core` facades keep accepting (and dropping) them, as before.
 */
const STRICT_FACADES: ReadonlySet<string> = new Set(VERB_NAMES);

/**
 * The typed refusal for undeclared arguments: an error-codes.md envelope with code
 * UNKNOWN_ARGUMENTS that names the unknown keys and lists the valid ones.
 */
export function unknownArgumentsResult(tool: string, unknown: string[], valid: string[]) {
  const error =
    `${tool} does not take ${unknown.map((k) => JSON.stringify(k)).join(", ")}. ` +
    `Valid arguments: ${valid.join(", ")}.`;
  return errorResult(JSON.stringify({ code: "UNKNOWN_ARGUMENTS", retryable: false, error, tool, unknown, valid }));
}

/** Keys the target schema declares; undefined when it accepts extra keys. */
function declaredKeys(schema: unknown): string[] | undefined {
  const s = schema as { shape?: Record<string, unknown>; _zod?: { def?: { catchall?: unknown } } } | undefined;
  if (!s?.shape) return undefined;
  const catchall = s._zod?.def?.catchall as { _zod?: { def?: { type?: string } } } | undefined;
  if (catchall && catchall._zod?.def?.type !== "never") return undefined;
  return Object.keys(s.shape);
}

/** Validate args with the target's own registered schema, then call its handler. */
async function dispatch(catalog: ToolCatalog, tool: string, args: Record<string, unknown>, extra: unknown) {
  const target = catalog.tools.get(tool);
  if (!target) return errorResult(`${tool} is not available on this server.`);
  const schema = target.registered.inputSchema as unknown as
    | { safeParseAsync: (v: unknown) => Promise<{ success: boolean; data?: unknown; error?: { issues?: Array<{ path: PropertyKey[]; message: string }> } }> }
    | undefined;
  const defined = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
  const keys = declaredKeys(schema);
  const picked = keys ? Object.fromEntries(Object.entries(defined).filter(([k]) => keys.includes(k))) : defined;
  if (!schema) return target.handler(picked, extra);
  const parsed = await schema.safeParseAsync(picked);
  if (!parsed.success) {
    const issues = (parsed.error?.issues ?? []).map((i) => `${i.path.map(String).join(".") || "(args)"}: ${i.message}`);
    return errorResult(`Invalid arguments for ${tool}: ${issues.join("; ") || "validation failed"}`);
  }
  return target.handler(parsed.data as Record<string, unknown>, extra);
}

/** The route of one facade call, exactly as the facade handler resolves it (action must be known). */
function resolveRoute(facade: Facade, args: Record<string, unknown>): Route | undefined {
  const actions = actionsOf(facade);
  if (actions) {
    const action = (typeof args.action === "string" ? args.action : undefined) ?? facade.defaultAction;
    if (!action || !Object.hasOwn(actions, action)) return undefined;
    return facade.route?.({ ...args, action }) ?? { tool: actions[action]!, args: omit(args, ["action"]) };
  }
  return facade.route?.(args) ?? { tool: facade.targets[0]!, args };
}

/**
 * Where a call to facade `name` goes: the legacy tool and the arguments it gets,
 * an error the facade would return, or undefined when `name` is not a facade or
 * the action is missing/unknown. Used by gates that admit calls per routed tool
 * (cli mcp-research-scope.ts).
 */
export function routeToolCall(name: string, args: Record<string, unknown>): Route | undefined {
  const facade = FACADE_BY_NAME.get(name);
  return facade ? resolveRoute(facade, args) : undefined;
}

function facadeHandler(catalog: ToolCatalog, facade: Facade, available: string[], declared?: string[]) {
  const accepted = declared ? new Set([...declared, ...(facade.hiddenArgs ?? [])]) : undefined;
  return async (args: Record<string, unknown>, extra: unknown) => {
    if (accepted && declared) {
      const unknown = Object.keys(args).filter((k) => !accepted.has(k));
      if (unknown.length > 0) return unknownArgumentsResult(facade.name, unknown, declared);
    }
    if (facade.actions) {
      const action = (args.action as string | undefined) ?? facade.defaultAction;
      if (!action || !available.includes(action)) {
        return errorResult(`${facade.name}: action must be one of ${available.join(", ")}.`);
      }
      args = { ...args, action };
    }
    const route = resolveRoute(facade, args)!;
    if ("error" in route) return errorResult(`${facade.name}: ${route.error}`);
    const run = () => dispatch(catalog, route.tool, route.args, extra);
    return facade.invoke ? facade.invoke(args, run) : run();
  };
}

export interface AppliedToolsets {
  listed: string[];
  selection: ToolsetSelection;
}

/**
 * Register facades and remove the captured tools the selection does not list.
 * `value` is the HYPERCRAWL_TOOLSETS string (undefined -> default).
 */
export function applyToolsets(server: McpServer, catalog: ToolCatalog, value: string | undefined): AppliedToolsets {
  const selection = parseToolsets(value);
  warnUnknown(selection, catalog);
  const wanted = (name: string) => selection.all || selection.names.has(name);
  const facadeNames = new Set(FACADES.map((f) => f.name));

  // Legacy registrations: drop the unlisted, and those a same-named facade replaces.
  for (const [name, captured] of catalog.tools) {
    if (!wanted(name) || facadeNames.has(name)) {
      captured.registered.remove();
      continue;
    }
    const description = DESCRIPTION_OVERRIDES[name];
    if (description) captured.registered.update({ description });
  }

  const listed = [...catalog.tools.keys()].filter((name) => wanted(name) && !facadeNames.has(name));
  for (const facade of FACADES) {
    if (!wanted(facade.name)) continue;
    const reachable = facade.targets.filter((t) => catalog.tools.has(t));
    if (reachable.length === 0) continue;
    const ext = facade.flagged?.();
    let shape: ZodRawShape = ext ? { ...facade.shape, ...ext.shape } : facade.shape;
    let available: string[] = [];
    const actions = actionsOf(facade);
    if (actions) {
      available = Object.entries(actions)
        .filter(([action, tool]) => (facade.actionTargets?.[action] ?? [tool]).some((t) => catalog.tools.has(t)))
        .map(([action]) => action);
      const action = z.enum(available as [string, ...string[]]);
      shape = { action: facade.defaultAction ? action.optional() : action, ...shape };
    }
    const original = catalog.tools.get(facade.name)?.config;
    const strict = STRICT_FACADES.has(facade.name);
    // A strict facade lets every key through validation so its handler can name the unknown
    // ones. The listed schema is unchanged (no additionalProperties for a plain verb, `{}` for a
    // passthrough one): the list stays as small as before, and the refusal says what is valid.
    const loose = z.object(shape).catchall(z.unknown());
    const inputSchema = strict
      ? (facade.passthrough ? loose : loose.meta({ additionalProperties: undefined }))
      : facade.passthrough ? loose : shape;
    // The prototype method bypasses the capture wrapper: facades are not legacy catalog entries.
    (McpServer.prototype.registerTool as unknown as (n: string, c: ToolConfig, cb: ToolHandler) => RegisteredTool).call(server, facade.name, {
      description: ext?.description ?? facade.description,
      inputSchema,
      ...(facade.annotations ?? original?.annotations ? { annotations: facade.annotations ?? original?.annotations } : {}),
    }, facadeHandler(catalog, facade, available, strict ? Object.keys(shape) : undefined) as ToolHandler);
    listed.push(facade.name);
  }
  return { listed, selection };
}
