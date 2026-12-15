/**
 * The 8 verbs: the default MCP surface (Phase 7 P7.1).
 *
 *   read · data · act · find · session · watch · runs · status
 *
 * Each verb is a facade in the same mechanism as the older `core` facades
 * (toolsets.ts): one discriminator (`action`, or `mode` for read) routes the call
 * to a captured legacy handler, whose own registered schema re-validates the
 * routed arguments. So a verb adds no new capability code path: egress checks,
 * strict objects and enums apply exactly as when the legacy tool is called, and
 * the call takes the routed tool's scope (TOOL_SCOPES).
 *
 * hypercrawl_runs is the existing runs facade (toolsets.ts). hypercrawl_data and
 * hypercrawl_status keep their names: an argument-free call routes to the old
 * single-purpose tool, and the bridge calls hypercrawl_status by name.
 *
 * act carries two verb-level write rules so no driver can skip them:
 *  - dry-run unless confirm:true (apply's rule), and confirm:true needs an
 *    idempotencyKey;
 *  - an idempotencyKey makes a committing call run once per tenant and key: a
 *    repeat (or a concurrent duplicate) replays the first result, and reusing a
 *    key with different arguments is refused. The record is in-process (24 h,
 *    bounded), so it does not survive a restart.
 */
import { z } from "zod";
import type { Facade } from "./toolsets.js";
import { currentTenant } from "./tenant-context.js";
import { runOnce, stable } from "./commit-once.js";
import { capabilityKeyOf } from "@hypercrawl/core";
import { logVerbCall } from "@hypercrawl/router";
import { snapshotFeatureEnabled } from "@hypercrawl/shared";

const str = (d?: string) => (d ? z.string().describe(d) : z.string()).optional();
const num = (d?: string) => (d ? z.number().describe(d) : z.number()).optional();
const bool = (d?: string) => (d ? z.boolean().describe(d) : z.boolean()).optional();
const strings = (d?: string) => (d ? z.array(z.string()).describe(d) : z.array(z.string())).optional();
const record = (d?: string) => (d ? z.record(z.string(), z.unknown()).describe(d) : z.record(z.string(), z.unknown())).optional();
const backend = z.enum(["playwright", "puppeteer"]).optional();
const waitUntil = z.enum(["load", "domcontentloaded", "networkidle"]).optional();

const omit = (args: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(Object.entries(args).filter(([k]) => !keys.includes(k)));
const pick = (args: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(Object.entries(args).filter(([k, v]) => keys.includes(k) && v !== undefined));
/** Keys hypercrawl_crawl_snapshot takes (HYPERCRAWL_SNAPSHOT). */
const SNAPSHOT_READ_KEYS = ["url", "waitUntil", "headless", "maxLines", "fetchFirst", "interactive"];

/** Site traversal keys shared by read mode=site, data action=site and find action=map. */
const siteShape = {
  maxPages: num(),
  maxDepth: num(),
  sameOrigin: bool(),
  includePaths: strings(),
  excludePaths: strings(),
  respectRobots: bool(),
  concurrency: num(),
  fetchMode: z.enum(["browser", "public-http-first"]).optional(),
};
const siteKeys = Object.keys(siteShape);
const trackShape = {
  previousHashes: z.record(z.string(), z.string()).optional(),
  track: bool(),
  trackAs: str(),
};
const pageOnlyKeys = ["format", "waitUntil", "actions", "includeData", "fetchFirst", "public"];

/**
 * read and data log one router request row per call (Phase 7 P7.5,
 * @hypercrawl/router; HYPERCRAWL_ROUTER_LOG). The candidate is the routed
 * mode/action; logging never changes or fails the call.
 */
const routeLogged = (intent: "read" | "data", candidate: (args: Record<string, unknown>) => string) =>
  (args: Record<string, unknown>, run: () => Promise<unknown>) => logVerbCall({
    intent, candidateId: candidate(args), url: args.url, keyOf: capabilityKeyOf,
    tenantId: currentTenant() ?? process.env.HYPERCRAWL_TENANT_ID ?? "local",
    authState: args.public === true ? "anonymous" : "unknown",
  }, run);

const READ: Facade = {
  name: "hypercrawl_read",
  description:
    "Pages as markdown. mode=page (default): url, rendered only when needed; actions run first; includeData " +
    "adds embedded JSON; public=true: anonymous HTTP GET only. mode=site: crawl from url (track=true diffs with " +
    "the last crawl). LinkedIn: hypercrawl_linkedin_read.",
  shape: {
    url: str(),
    mode: z.enum(["page", "site"]).optional(),
    public: bool(),
    format: z.enum(["markdown", "html"]).optional(),
    waitUntil,
    actions: z.array(z.record(z.string(), z.unknown())).optional()
      .describe("[{type:click|fill|waitForSelector, selector, value?}|{type:waitForTimeout, ms}]"),
    includeData: bool(),
    fetchFirst: bool(),
    backend,
    headless: bool(),
    ...siteShape,
    ...trackShape,
  },
  route: (args) => {
    const mode = (args.mode as string | undefined) ?? "page";
    const rest = omit(args, ["mode"]);
    // No LinkedIn mode: the bridge reads LinkedIn through the user's Chrome only for a call
    // named hypercrawl_linkedin_read, which stays listed by name.
    if (mode !== "page" && mode !== "site") return { error: `mode must be page or site; for LinkedIn use hypercrawl_linkedin_read.` };
    if (mode === "site") {
      if (rest.public === true) return { error: "public applies to mode=page; for a site pass fetchMode=public-http-first." };
      return { tool: "hypercrawl_crawl_site", args: { ...omit(rest, pageOnlyKeys), intent: "markdown" } };
    }
    if (rest.public === true) return { tool: "hypercrawl_crawl_public", args: { url: rest.url } };
    // format=snapshot exists only with HYPERCRAWL_SNAPSHOT=1 (the facade schema refuses it otherwise).
    if (rest.format === "snapshot") return { tool: "hypercrawl_crawl_snapshot", args: pick(rest, SNAPSHOT_READ_KEYS) };
    return { tool: "hypercrawl_crawl", args: omit(rest, [...siteKeys, ...Object.keys(trackShape), "public", "maxLines", "interactive"]) };
  },
  flagged: () => snapshotFeatureEnabled() ? {
    shape: {
      format: z.enum(["markdown", "html", "snapshot"]).optional()
        .describe("snapshot (experimental): compact accessibility tree, one line per node, @refs on controls"),
      maxLines: num("format=snapshot: line cap (default 400)"),
      interactive: bool("format=snapshot: controls and headings only (default cap 100)"),
    },
  } : undefined,
  targets: ["hypercrawl_crawl", "hypercrawl_crawl_public", "hypercrawl_crawl_site", "hypercrawl_crawl_snapshot"],
  injects: { hypercrawl_crawl_site: ["intent"] },
  passthrough: true,
  // budgetMs: the page deadline, a hidden hypercrawl_crawl option (docs/error-codes.md).
  hiddenArgs: ["budgetMs"],
  annotations: { readOnlyHint: true, openWorldHint: true },
  invoke: routeLogged("read", (args) => `read:${args.mode === "site" ? "site" : args.public === true ? "public" : args.format === "snapshot" ? "snapshot" : "page"}`),
};

const DATA: Facade = {
  name: "hypercrawl_data",
  description:
    "Structured data. action=get (default): cheapest first (API replay, embedded JSON, markdown); learn=true " +
    "records the data API. acquire: full ladder (learned tool, agent, vision) within maxUsd. " +
    "extract: run learned tool (domain, tool). generate: learn tools for url (LLM; public=true: anonymous). " +
    "inspect: page structure. quality: check domain's tools on url. platform: platform+capability records. " +
    "site: data across a site.",
  shape: {
    url: str(),
    needle: str("Substring expected in the data"),
    learn: bool(),
    maxUsd: num(), maxSlotSeconds: num(), fetchFirst: bool(),
    backend, headless: bool(),
    domain: str(), tool: str(), public: bool(), maxChars: num(),
    platform: str("e.g. reddit"),
    capability: z.enum(["profile", "posts", "events", "guests", "search", "comments", "company", "followers"]).optional(),
    input: record(), limit: num(), purpose: str("On X, say if you need older history"),
    ...siteShape,
    ...trackShape,
  },
  actions: {
    get: "hypercrawl_data", acquire: "hypercrawl_acquire", extract: "hypercrawl_extract",
    generate: "hypercrawl_generate", inspect: "hypercrawl_analyze", quality: "hypercrawl_quality",
    platform: "hypercrawl_platform", site: "hypercrawl_crawl_site",
  },
  actionTargets: { generate: ["hypercrawl_generate", "hypercrawl_generate_public"] },
  defaultAction: "get",
  route: (args) => {
    const rest = omit(args, ["action"]);
    if (args.action === "generate" && args.public === true) return { tool: "hypercrawl_generate_public", args: { url: rest.url } };
    if (args.action === "site") return { tool: "hypercrawl_crawl_site", args: { ...rest, intent: "data" } };
    return undefined;
  },
  targets: [
    "hypercrawl_data", "hypercrawl_acquire", "hypercrawl_extract", "hypercrawl_generate", "hypercrawl_generate_public",
    "hypercrawl_analyze", "hypercrawl_quality", "hypercrawl_platform", "hypercrawl_crawl_site",
  ],
  injects: { hypercrawl_crawl_site: ["intent"] },
  passthrough: true,
  invoke: routeLogged("data", (args) => `data:${String(args.action)}${args.action === "generate" && args.public === true ? ":public" : ""}`),
};

const BROWSER_STEPS = [
  "navigate", "click", "type", "select", "scroll", "key", "upload", "download", "screenshot", "evaluate", "tab_open", "tab_close",
] as const;

/** act actions that change something outside the caller's own browser view. */
const COMMIT_GATED = new Set(["apply", "script"]);

const ACT: Facade = {
  name: "hypercrawl_act",
  description:
    "Act on a site. Browser steps need sessionId from hypercrawl_session action=open; snapshot lists elements " +
    "with refs. agent: an LLM drives a browser from url toward goal. apply: fill a form from profile; DRY-RUN " +
    "unless confirm:true, which needs idempotencyKey; so is script (scriptId, inputs; author:true first). " +
    "A keyed call runs once; repeats return the first result.",
  shape: {
    sessionId: str(), url: str(), waitUntil,
    ref: str(), selector: str(), role: str(), text: str(), x: num(), y: num(),
    clear: bool(), submit: bool(), value: str(), key: str("e.g. Enter"),
    direction: z.enum(["up", "down"]).optional(), amount: num(), paths: strings(),
    filename: str(), index: num(), script: str(), arg: z.unknown().optional(),
    goal: str(), driver: z.enum(["dom", "vision"]).optional(),
    schema: record(), allowDomains: strings(), allowActions: strings(),
    maxSteps: num(), maxUsd: num(), backend, headless: bool(), snapshot: z.enum(["aria", "dom"]).optional(),
    profile: record("{fields, answers?}"), context: str(), storageState: record(),
    confirm: bool(), scriptId: str(), inputs: record(), author: bool(),
    idempotencyKey: z.string().min(1).max(200).optional(),
  },
  actions: {
    ...Object.fromEntries(BROWSER_STEPS.map((a) => [a, `hypercrawl_browser_${a}`])),
    snapshot: "hypercrawl_browser_read_page",
    agent: "hypercrawl_agent",
    apply: "hypercrawl_apply",
    script: "hypercrawl_script_run",
  },
  targets: [
    ...BROWSER_STEPS.map((a) => `hypercrawl_browser_${a}`), "hypercrawl_browser_read_page", "hypercrawl_agent", "hypercrawl_apply",
    "hypercrawl_script_run", "hypercrawl_browser_observe", "hypercrawl_browser_step",
  ],
  flagged: () => snapshotFeatureEnabled() ? {
    // HYPERCRAWL_SNAPSHOT=1 only: the actions, keys and description below exist only then.
    actions: { observe: "hypercrawl_browser_observe", step: "hypercrawl_browser_step" },
    description:
      "Act on a site. Browser steps need sessionId from hypercrawl_session action=open; snapshot lists elements " +
      "with refs. observe (experimental): compact tree with @refs and a snapshotId; step: one op " +
      "(click|fill|select|press|scroll|wait|navigate) by ref (or role+name) from the latest snapshotId, returns the " +
      "diff and a new snapshotId; an irreversible step needs confirm:true. agent: an LLM drives a browser from url " +
      "toward goal. apply: fill a form from profile; DRY-RUN unless confirm:true, which needs idempotencyKey; so is " +
      "script (scriptId, inputs; author:true first). A keyed call runs once; repeats return the first result.",
    shape: {
      snapshotId: str("step: from observe or the previous step"),
      op: z.enum(["click", "fill", "select", "press", "scroll", "wait", "navigate"]).optional(),
      name: str("step: accessible name, with role, instead of ref"),
      maxLines: num("observe: line cap (default 400)"),
      interactive: bool("observe: controls and headings only (default cap 100)"),
      ms: num("step wait: timeout or pause"),
      urlChange: bool("step wait: until the page navigates"),
    },
  } : undefined,
  invoke: actInvoke,
};

const FIND: Facade = {
  name: "hypercrawl_find",
  description:
    "Discover URLs. action=search (default): web search for query; scrape=true also reads each result. map: a " +
    "site's URLs from url. platform: search a platform (platform, query or input).",
  shape: {
    query: str(), context: str(),
    provider: z.enum(["duckduckgo", "bing", "brave", "searxng", "serper"]).optional(),
    searxngBaseUrl: str(), maxResults: num(), maxAttempts: num(), scrape: bool(),
    url: str(), ...siteShape, backend, headless: bool(),
    platform: str(), input: record(),
    limit: num(), purpose: str(),
  },
  actions: { search: "hypercrawl_search", map: "hypercrawl_map", platform: "hypercrawl_platform" },
  defaultAction: "search",
  route: (args) => {
    if (args.action !== "platform") return undefined;
    const rest = omit(args, ["action", "query"]);
    const input = rest.input ?? (typeof args.query === "string" ? { q: args.query } : undefined);
    return { tool: "hypercrawl_platform", args: { ...rest, capability: "search", ...(input ? { input } : {}) } };
  },
  targets: ["hypercrawl_search", "hypercrawl_map", "hypercrawl_platform"],
  injects: { hypercrawl_platform: ["capability"] },
  invoke: findInvoke,
};

type TextResult = { isError?: boolean; content?: Array<{ type?: string; text?: string }> };

/**
 * action=platform: hypercrawl_platform explains a platform that cannot answer (an upstream
 * refusal, an unknown provider, an unsupported capability) in plain text with no isError.
 * A caller reading `records` would then fail to resolve against it with no error to act
 * on, so through the find verb any non-error answer that is not a JSON object becomes a
 * typed error: code PLATFORM_UNAVAILABLE (docs/error-codes.md), with the upstream HTTP
 * status when the message names one.
 */
async function findInvoke(args: Record<string, unknown>, run: () => Promise<unknown>): Promise<unknown> {
  const r = await run();
  if (args.action !== "platform") return r;
  const res = r as TextResult | undefined;
  if (!res || res.isError || !Array.isArray(res.content)) return r;
  const text = res.content.map((c) => (typeof c.text === "string" ? c.text : "")).join("\n").trim();
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return r;
  } catch {
    /* plain text: an explanation, not records */
  }
  const status = /\bHTTP (\d{3})\b/.exec(text)?.[1];
  const body = {
    code: "PLATFORM_UNAVAILABLE", retryable: false, error: text || "the platform returned no records",
    ...(typeof args.platform === "string" ? { platform: args.platform } : {}),
    ...(status ? { status: Number(status) } : {}),
  };
  return { isError: true, content: [{ type: "text", text: JSON.stringify(body) }] };
}

const SESSION_ROUTES: Record<string, Partial<Record<"login" | "account" | "browser", string>>> = {
  list: { login: "hypercrawl_auth_list", account: "hypercrawl_account_list", browser: "hypercrawl_browser_list" },
  save: { login: "hypercrawl_auth_save", account: "hypercrawl_account_save" },
  delete: { login: "hypercrawl_auth_delete", account: "hypercrawl_account_remove" },
};

const SESSION: Facade = {
  name: "hypercrawl_session",
  description:
    "Logins and browsers. kind=login (per domain), account (platform pool; implied by label) or browser. save: " +
    "domain+sessionId captures an open browser, or platform+label. check: cookie access (no values). login_start " +
    "(platform, label): liveUrl for a person. open (url, authDomain) returns sessionId.",
  shape: {
    kind: z.enum(["login", "account", "browser"]).optional(),
    domain: str(), sessionId: str(), platform: str(), label: str(), proxy: str(), loginId: str(),
    url: str(), headless: bool(), authDomain: str(), storageState: record(),
  },
  actions: {
    list: "hypercrawl_auth_list", save: "hypercrawl_auth_save", delete: "hypercrawl_auth_delete",
    check: "hypercrawl_cookie_sync", login_start: "hypercrawl_auth_login_start",
    login_status: "hypercrawl_auth_login_status", verify: "hypercrawl_account_verify",
    open: "hypercrawl_browser_open", close: "hypercrawl_browser_close", tabs: "hypercrawl_browser_tab_list",
  },
  actionTargets: Object.fromEntries(Object.entries(SESSION_ROUTES).map(([a, kinds]) => [a, Object.values(kinds)])),
  route: (args) => {
    const kinds = SESSION_ROUTES[args.action as string];
    if (!kinds) return undefined;
    const kind = (args.kind as string | undefined)
      ?? (args.action !== "list" && typeof args.label === "string" ? "account" : "login");
    const tool = kinds[kind as keyof typeof kinds];
    if (!tool) return { error: `action=${String(args.action)} does not apply to kind=${kind}.` };
    return { tool, args: omit(args, ["action", "kind"]) };
  },
  targets: [
    "hypercrawl_auth_save", "hypercrawl_auth_list", "hypercrawl_auth_delete", "hypercrawl_cookie_sync",
    "hypercrawl_auth_login_start", "hypercrawl_auth_login_status", "hypercrawl_account_save",
    "hypercrawl_account_list", "hypercrawl_account_verify", "hypercrawl_account_remove",
    "hypercrawl_browser_open", "hypercrawl_browser_close", "hypercrawl_browser_list", "hypercrawl_browser_tab_list",
  ],
};

const WATCH_ROUTES: Record<"schedule" | "webhook" | "track", Partial<Record<string, string>>> = {
  schedule: {
    create: "hypercrawl_schedule_create", list: "hypercrawl_schedule_list", enable: "hypercrawl_schedule_set_enabled",
    disable: "hypercrawl_schedule_set_enabled", delete: "hypercrawl_schedule_delete",
  },
  webhook: {
    create: "hypercrawl_webhook_create", list: "hypercrawl_webhook_list", enable: "hypercrawl_webhook_set_enabled",
    disable: "hypercrawl_webhook_set_enabled", delete: "hypercrawl_webhook_delete",
  },
  track: { list: "hypercrawl_track_list", get: "hypercrawl_track_get", delete: "hypercrawl_track_delete" },
};

const WATCH: Facade = {
  name: "hypercrawl_watch",
  description:
    "Recurring work. type=schedule (cron, run kind+input; scheduleId), webhook (url on run.succeeded|run.failed, " +
    "secret; webhookId) or track (streams from hypercrawl_read mode=site track=true; stream; get is track " +
    "only). type is implied by the id.",
  shape: {
    type: z.enum(["schedule", "webhook", "track"]).optional(),
    cron: str(), kind: str("Run kind, e.g. crawl"), input: record(), timezone: str(), enabled: bool(),
    event: z.enum(["run.succeeded", "run.failed"]).optional(), url: str(), secret: str(),
    scheduleId: str(), webhookId: str(), stream: str(), limit: num(),
  },
  actions: {
    create: "hypercrawl_schedule_create", list: "hypercrawl_schedule_list", get: "hypercrawl_track_get",
    enable: "hypercrawl_schedule_set_enabled", disable: "hypercrawl_schedule_set_enabled", delete: "hypercrawl_schedule_delete",
  },
  actionTargets: Object.fromEntries(
    ["create", "list", "get", "enable", "disable", "delete"].map((a) => [
      a, Object.values(WATCH_ROUTES).map((r) => r[a]).filter((t): t is string => !!t),
    ]),
  ),
  route: (args) => {
    const action = args.action as string;
    const type = (args.type as keyof typeof WATCH_ROUTES | undefined)
      ?? (args.webhookId !== undefined || args.event !== undefined || args.secret !== undefined ? "webhook"
        : args.stream !== undefined || action === "get" ? "track" : "schedule");
    const tool = WATCH_ROUTES[type]?.[action];
    if (!tool) {
      return {
        error: type === "track" && action === "create"
          ? "a tracking stream is created by hypercrawl_read mode=site track=true."
          : `action=${action} does not apply to type=${type}.`,
      };
    }
    const rest = omit(args, ["action", "type"]);
    if (action === "enable" || action === "disable") return { tool, args: { ...rest, enabled: action === "enable" } };
    return { tool, args: rest };
  },
  targets: [...new Set(Object.values(WATCH_ROUTES).flatMap((r) => Object.values(r) as string[]))],
};

const STATUS: Facade = {
  name: "hypercrawl_status",
  description:
    "Read-only state. action=server (default): version. setup: configured capabilities. metrics, events, speed: " +
    "telemetry. scripts: action scripts. tools: learned extract tools; tool: one (domain, tool).",
  // Only state reads: the bridge treats a call named hypercrawl_status as stateless (it
  // retains no engine), so nothing here may fetch a page or use a browser session.
  shape: { domain: str(), tool: str(), url_pattern: str(), limit: num() },
  actions: {
    server: "hypercrawl_status", setup: "hypercrawl_setup", metrics: "hypercrawl_metrics", events: "hypercrawl_events",
    speed: "hypercrawl_speed", scripts: "hypercrawl_script_list", tools: "hypercrawl_tools", tool: "hypercrawl_tool_get",
  },
  defaultAction: "server",
  targets: [
    "hypercrawl_status", "hypercrawl_setup", "hypercrawl_metrics", "hypercrawl_events", "hypercrawl_speed",
    "hypercrawl_script_list", "hypercrawl_tools", "hypercrawl_tool_get",
  ],
  annotations: { readOnlyHint: true },
};

/** Verbs defined here, in listing order (hypercrawl_runs is the runs facade in toolsets.ts). */
export const VERB_FACADES: Facade[] = [READ, DATA, ACT, FIND, SESSION, WATCH, STATUS];

/** The 8 verb names (the default toolset adds hypercrawl_linkedin_read, kept for the bridge). */
export const VERB_NAMES = [
  "hypercrawl_read", "hypercrawl_data", "hypercrawl_act", "hypercrawl_find",
  "hypercrawl_session", "hypercrawl_watch", "hypercrawl_runs", "hypercrawl_status",
] as const;

/* ------------------------------------------------------------------------ */
/* act: dry-run unless confirm, and idempotency keys                        */
/* ------------------------------------------------------------------------ */

const refuse = (text: string) => ({ isError: true as const, content: [{ type: "text" as const, text: `hypercrawl_act: ${text}` }] });

/**
 * Committing actions whose target keeps a durable receipt of its own: the script runtime
 * records its claim (and releases it when nothing was pressed), so the verb lets a failed
 * keyed call run again and leaves the decision to the runtime. Every other committing
 * action (apply) has only this slot, so a confirmed call keeps it once it has started.
 */
const DURABLE_RECEIPTS = new Set(["script"]);

async function actInvoke(args: Record<string, unknown>, run: () => Promise<unknown>): Promise<unknown> {
  const action = String(args.action);
  const key = typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined;
  const gated = COMMIT_GATED.has(action);
  if (gated && args.confirm === true && !key) {
    return refuse("confirm:true commits an irreversible write and needs an idempotencyKey (any unique string you reuse on retry).");
  }
  // A dry-run (a gated action without confirm:true) commits nothing: never recorded, so the
  // same key can confirm after a preview. A ref step (HYPERCRAWL_SNAPSHOT) takes its key to
  // its own durable receipt: each step names a new snapshotId, so this slot's argument
  // fingerprint would refuse every retry as a different call.
  if (!key || (gated && args.confirm !== true) || action === "step") return run();

  const committing = gated && args.confirm === true && !DURABLE_RECEIPTS.has(action);
  return runOnce(`verb\u0000${currentTenant() ?? ""}\u0000${key}`, stable(omit(args, ["idempotencyKey"])), run, {
    keepOnFailure: committing,
    mismatch: () => refuse(`idempotencyKey "${key}" was already used with different arguments; use a new key.`),
    inDoubt: (detail) =>
      refuse(
        `idempotencyKey "${key}" already ran and failed after it started (${detail}). It may or may not have ` +
          "submitted, so it is not run again. Check the target, then use a new key if it did not go through.",
      ),
  });
}
