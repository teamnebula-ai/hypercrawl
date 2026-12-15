/**
 * The 8-verb default surface (Phase 7 P7.1): read, data, act, find, session,
 * watch, runs, status (+ hypercrawl_linkedin_read, kept by name for the bridge).
 *
 * Covers: verb routing (every Phase 1 tool is reachable through a verb),
 * schema coverage (a verb declares every key its targets accept), scope
 * enforcement (a verb call takes the routed tool's scope), legacy parity
 * (same handler, identical result on fixtures), and act's verb-level rules
 * (dry-run unless confirm, idempotency key).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { setEgressResolver } from "@hypercrawl/core";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createServer, type ServerDeps } from "./index.js";
import { BrowserSessionStore } from "./browser-sessions.js";
import { FACADES, TOOLSETS, TOOL_SCOPES, parseToolsets, routeToolCall, toolScope } from "./toolsets.js";
import { VERB_NAMES } from "./verbs.js";
import phase1 from "./phase1-tool-names.json" with { type: "json" };
import type { Template } from "@hypercrawl/shared";

/** Public reads of public.test are served from a fixture; every other URL takes the real path. */
const PUBLIC_FIXTURE_HTML =
  "<html><head><title>Fixture</title></head><body><main><h1>Fixture article</h1>" +
  "<p>" + "A paragraph of readable public text for the parity fixture. ".repeat(12) + "</p></main></body></html>";
vi.mock("./public-fetch.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./public-fetch.js")>();
  return {
    ...real,
    fetchPublicText: async (raw: string, options?: { signal?: AbortSignal }) =>
      new URL(raw).hostname === "public.test" ? PUBLIC_FIXTURE_HTML : real.fetchPublicText(raw, options),
  };
});

function templateFor(url: string): Template {
  const target = new URL(url);
  const domain = target.hostname;
  const url_pattern = `${domain}${target.pathname}`;
  const now = "2026-10-13T00:00:00.000Z";
  return { domain, url_pattern, template_version: "1.0.0", version: 1, hit_count: 0, created_at: now, updated_at: now,
    tools: [{ name: "extract_title", description: "Read a title", inputSchema: {},
      _ghost_meta: { domain, url_pattern, version: 1, generated_at: now, type: "extract",
        selectors: { title: { primary: { method: "by_context", selector: "h1", confidence: 1 }, fallbacks: [] } } },
    }],
  };
}

const RUN_ID = "11111111-1111-4111-8111-111111111111";

function runToolsStub() {
  const run = { id: RUN_ID, kind: "crawl", status: "succeeded", datasetId: null, error: null, costUsd: 0 };
  return {
    tenantId: () => "t", knownKinds: ["crawl"],
    enqueueRun: vi.fn(async () => run), getRun: vi.fn(async () => run), listRuns: vi.fn(async () => [run]),
    getDataset: vi.fn(async () => ({ dataset: null, items: [] })),
    createSchedule: vi.fn(async () => ({ id: "s1" })), listSchedules: vi.fn(async () => [{ id: "s1" }]),
    setScheduleEnabled: vi.fn(async () => true), deleteSchedule: vi.fn(async () => true),
    createWebhook: vi.fn(async () => ({ id: "w1" })), listWebhooks: vi.fn(async () => [{ id: "w1" }]),
    setWebhookEnabled: vi.fn(async () => true), deleteWebhook: vi.fn(async () => true),
  };
}

const store = new BrowserSessionStore({ open: async () => { throw new Error("no browser in tests"); }, maxSessions: 1 });
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  setEgressResolver(null);
  await Promise.all(closers.splice(0).map((c) => c()));
  delete process.env.HYPERCRAWL_EVALUATE;
});

function baseDeps(extra: Partial<ServerDeps> = {}): ServerDeps {
  return {
    version: "test", tenantId: "t", fetchHtml: async () => "<html><body><h1>Hi</h1></body></html>",
    registry: { listAll: async () => [], findByDomain: async () => [] } as never,
    browserSessions: store, runTools: runToolsStub() as never,
    authList: async () => [{ domain: "x.com", cookieCount: 2, savedAt: "2026-01-01" }],
    authDelete: async () => 1,
    accountList: async () => [],
    accountRemove: async () => 1,
    doctor: async () => ["llm: not configured"],
    runAgent: async () => ({ data: { ok: true }, transcript: [], finalUrl: "https://x.test", finalMarkdown: "", stoppedReason: "finished", steps: 1, usdSpent: 0 }) as never,
    ...extra,
  } as ServerDeps;
}

async function connect(toolsets: string | undefined, extra: Partial<ServerDeps> = {}) {
  const deps = baseDeps(extra);
  const server = createServer(toolsets === undefined ? { ...deps, toolsets: "" } : { ...deps, toolsets });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "verbs-test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  closers.push(() => Promise.all([client.close(), server.close()]));
  return client;
}

const textOf = (r: unknown) => ((r as { content: Array<{ text?: string }> }).content[0]?.text ?? "");

/**
 * One verb call per Phase 1 tool: [legacy tool, verb, verb arguments].
 * tool_rename / tool_delete are registry housekeeping: they live in the `admin`
 * toolset, not in a verb (asserted separately).
 */
const VERB_ROUTES: Array<[string, string, Record<string, unknown>]> = [
  // read
  ["hypercrawl_crawl", "hypercrawl_read", { url: "https://e.test/" }],
  ["hypercrawl_crawl_public", "hypercrawl_read", { url: "https://e.test/", public: true }],
  ["hypercrawl_crawl_site", "hypercrawl_read", { url: "https://e.test/", mode: "site" }],
  ["hypercrawl_crawl_site", "hypercrawl_data", { action: "site", url: "https://e.test/" }],
  // data
  ["hypercrawl_data", "hypercrawl_data", { url: "https://e.test/" }],
  ["hypercrawl_acquire", "hypercrawl_data", { action: "acquire", url: "https://e.test/" }],
  ["hypercrawl_extract", "hypercrawl_data", { action: "extract", url: "https://e.test/", domain: "e.test", tool: "t" }],
  ["hypercrawl_generate", "hypercrawl_data", { action: "generate", url: "https://e.test/" }],
  ["hypercrawl_generate_public", "hypercrawl_data", { action: "generate", url: "https://e.test/", public: true }],
  ["hypercrawl_analyze", "hypercrawl_data", { action: "inspect", url: "https://e.test/" }],
  ["hypercrawl_platform", "hypercrawl_data", { action: "platform", platform: "reddit", capability: "posts" }],
  ["hypercrawl_quality", "hypercrawl_data", { action: "quality", url: "https://e.test/", domain: "e.test" }],
  // find
  ["hypercrawl_search", "hypercrawl_find", { query: "q" }],
  ["hypercrawl_map", "hypercrawl_find", { action: "map", url: "https://e.test/" }],
  // act
  ...(["navigate", "click", "type", "select", "scroll", "key", "upload", "download", "screenshot", "evaluate", "tab_open", "tab_close"] as const)
    .map((a): [string, string, Record<string, unknown>] => [`hypercrawl_browser_${a}`, "hypercrawl_act", { action: a, sessionId: "s" }]),
  ["hypercrawl_browser_read_page", "hypercrawl_act", { action: "snapshot", sessionId: "s" }],
  ["hypercrawl_agent", "hypercrawl_act", { action: "agent", url: "https://e.test/", goal: "g" }],
  ["hypercrawl_apply", "hypercrawl_act", { action: "apply", url: "https://e.test/", profile: { fields: {} } }],
  ["hypercrawl_script_run", "hypercrawl_act", { action: "script", sessionId: "s", scriptId: "x.post" }],
  // session
  ["hypercrawl_auth_save", "hypercrawl_session", { action: "save", domain: "x.com" }],
  ["hypercrawl_auth_list", "hypercrawl_session", { action: "list" }],
  ["hypercrawl_auth_delete", "hypercrawl_session", { action: "delete", domain: "x.com" }],
  ["hypercrawl_cookie_sync", "hypercrawl_session", { action: "check", domain: "x.com" }],
  ["hypercrawl_auth_login_start", "hypercrawl_session", { action: "login_start", platform: "instagram", label: "a" }],
  ["hypercrawl_auth_login_status", "hypercrawl_session", { action: "login_status", loginId: "l" }],
  ["hypercrawl_account_save", "hypercrawl_session", { action: "save", kind: "account", platform: "instagram", label: "a" }],
  ["hypercrawl_account_list", "hypercrawl_session", { action: "list", kind: "account" }],
  ["hypercrawl_account_verify", "hypercrawl_session", { action: "verify", platform: "instagram", label: "a" }],
  ["hypercrawl_account_remove", "hypercrawl_session", { action: "delete", kind: "account", platform: "instagram", label: "a" }],
  ["hypercrawl_browser_open", "hypercrawl_session", { action: "open", url: "https://e.test/" }],
  ["hypercrawl_browser_close", "hypercrawl_session", { action: "close", sessionId: "s" }],
  ["hypercrawl_browser_list", "hypercrawl_session", { action: "list", kind: "browser" }],
  ["hypercrawl_browser_tab_list", "hypercrawl_session", { action: "tabs", sessionId: "s" }],
  // watch
  ["hypercrawl_schedule_create", "hypercrawl_watch", { action: "create", type: "schedule", cron: "0 * * * *", kind: "crawl" }],
  ["hypercrawl_schedule_list", "hypercrawl_watch", { action: "list", type: "schedule" }],
  ["hypercrawl_schedule_set_enabled", "hypercrawl_watch", { action: "disable", type: "schedule", scheduleId: "s1" }],
  ["hypercrawl_schedule_delete", "hypercrawl_watch", { action: "delete", type: "schedule", scheduleId: "s1" }],
  ["hypercrawl_webhook_create", "hypercrawl_watch", { action: "create", type: "webhook", event: "run.failed", url: "https://e.test/h", secret: "x".repeat(16) }],
  ["hypercrawl_webhook_list", "hypercrawl_watch", { action: "list", type: "webhook" }],
  ["hypercrawl_webhook_set_enabled", "hypercrawl_watch", { action: "enable", type: "webhook", webhookId: "w1" }],
  ["hypercrawl_webhook_delete", "hypercrawl_watch", { action: "delete", type: "webhook", webhookId: "w1" }],
  ["hypercrawl_track_list", "hypercrawl_watch", { action: "list", type: "track" }],
  ["hypercrawl_track_get", "hypercrawl_watch", { action: "get", type: "track", stream: "x" }],
  ["hypercrawl_track_delete", "hypercrawl_watch", { action: "delete", type: "track", stream: "x" }],
  // runs
  ["hypercrawl_run", "hypercrawl_runs", { action: "start", kind: "crawl" }],
  ["hypercrawl_run_get", "hypercrawl_runs", { action: "get", runId: RUN_ID }],
  ["hypercrawl_run_list", "hypercrawl_runs", { action: "list" }],
  ["hypercrawl_dataset_get", "hypercrawl_runs", { action: "dataset", datasetId: "d" }],
  // status
  ["hypercrawl_status", "hypercrawl_status", {}],
  ["hypercrawl_setup", "hypercrawl_status", { action: "setup" }],
  ["hypercrawl_metrics", "hypercrawl_status", { action: "metrics" }],
  ["hypercrawl_events", "hypercrawl_status", { action: "events" }],
  ["hypercrawl_speed", "hypercrawl_status", { action: "speed" }],
  ["hypercrawl_tools", "hypercrawl_status", { action: "tools" }],
  ["hypercrawl_tool_get", "hypercrawl_status", { action: "tool", domain: "e.test", tool: "t" }],
  ["hypercrawl_script_list", "hypercrawl_status", { action: "scripts" }],
];

const EXPECTED_VERBS = [
  "hypercrawl_act", "hypercrawl_data", "hypercrawl_find", "hypercrawl_linkedin_read", "hypercrawl_read",
  "hypercrawl_runs", "hypercrawl_session", "hypercrawl_status", "hypercrawl_watch",
];

describe("default surface: 8 verbs", () => {
  it("lists exactly the 8 verbs plus hypercrawl_linkedin_read by default", async () => {
    expect([...VERB_NAMES].sort()).toEqual(EXPECTED_VERBS.filter((n) => n !== "hypercrawl_linkedin_read"));
    expect([...parseToolsets(undefined).names].sort()).toEqual(EXPECTED_VERBS);
    expect([...parseToolsets("default").names].sort()).toEqual(EXPECTED_VERBS);
    const client = await connect(undefined);
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(EXPECTED_VERBS);
  });

  it("keeps core selectable", async () => {
    const client = await connect("core");
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([
      "hypercrawl_acquire", "hypercrawl_agent", "hypercrawl_auth", "hypercrawl_browser", "hypercrawl_crawl",
      "hypercrawl_data", "hypercrawl_extract", "hypercrawl_linkedin_read", "hypercrawl_platform", "hypercrawl_runs",
      "hypercrawl_search",
    ]);
  });

  it("lists every Phase 1 tool under legacy and no verb-only name", async () => {
    process.env.HYPERCRAWL_EVALUATE = "1";
    const client = await connect("legacy");
    const names = new Set((await client.listTools()).tools.map((t) => t.name));
    expect(phase1.names.filter((n) => !names.has(n))).toEqual([]);
    for (const n of ["hypercrawl_read", "hypercrawl_act", "hypercrawl_find", "hypercrawl_session", "hypercrawl_watch"]) {
      expect(names.has(n)).toBe(false);
    }
  });

  it("keeps registry housekeeping in the admin toolset", () => {
    expect([...TOOLSETS.admin!].sort()).toEqual(["hypercrawl_tool_delete", "hypercrawl_tool_rename"]);
  });
});

describe("verb routing", () => {
  it("reaches every Phase 1 tool through a verb", () => {
    const covered = new Set(VERB_ROUTES.map(([legacy]) => legacy));
    const housekeeping = new Set(TOOLSETS.admin);
    // Listed by name on the default surface (the bridge intercepts it by name).
    const byName = new Set(TOOLSETS.verbs!.filter((n) => !FACADES.some((f) => f.name === n)));
    expect([...byName]).toEqual(["hypercrawl_linkedin_read"]);
    expect(phase1.names.filter((n) => !covered.has(n) && !housekeeping.has(n) && !byName.has(n))).toEqual([]);
  });

  it.each(VERB_ROUTES)("%s is reached by %s", (legacy, verb, args) => {
    const route = routeToolCall(verb, args);
    expect(route && "tool" in route ? route.tool : route).toBe(legacy);
  });

  it("forces the read and data intents of a site crawl", () => {
    const read = routeToolCall("hypercrawl_read", { url: "https://e.test/", mode: "site", maxPages: 3 });
    expect(read && "args" in read ? read.args : read).toMatchObject({ intent: "markdown", maxPages: 3 });
    const data = routeToolCall("hypercrawl_data", { action: "site", url: "https://e.test/", needle: "x" });
    expect(data && "tool" in data ? [data.tool, data.args] : data).toEqual(["hypercrawl_crawl_site", { url: "https://e.test/", needle: "x", intent: "data" }]);
  });

  it("infers the session kind and watch type from the ids given", () => {
    const tool = (verb: string, args: Record<string, unknown>) => {
      const r = routeToolCall(verb, args);
      return r && "tool" in r ? r.tool : r;
    };
    expect(tool("hypercrawl_session", { action: "delete", platform: "instagram", label: "a" })).toBe("hypercrawl_account_remove");
    expect(tool("hypercrawl_watch", { action: "delete", webhookId: "w1" })).toBe("hypercrawl_webhook_delete");
    expect(tool("hypercrawl_watch", { action: "get", stream: "x" })).toBe("hypercrawl_track_get");
    expect(tool("hypercrawl_watch", { action: "list" })).toBe("hypercrawl_schedule_list");
    expect(routeToolCall("hypercrawl_watch", { action: "get", type: "schedule" })).toHaveProperty("error");
    expect(routeToolCall("hypercrawl_watch", { action: "create", type: "track" })).toHaveProperty("error");
    expect(routeToolCall("hypercrawl_read", { url: "https://e.test/", mode: "site", public: true })).toHaveProperty("error");
  });

  it("returns undefined for a name that is not a facade", () => {
    expect(routeToolCall("hypercrawl_map", {})).toBeUndefined();
    expect(routeToolCall("nope", {})).toBeUndefined();
  });
});

describe("verb schemas cover their targets", () => {
  it("declares every key each routed legacy tool accepts", () => {
    process.env.HYPERCRAWL_EVALUATE = "1";
    const spy = vi.spyOn(McpServer.prototype, "registerTool");
    createServer({ ...baseDeps(), toolsets: "all" });
    const legacyKeys = new Map<string, string[]>();
    for (const [name, config] of spy.mock.calls as unknown as Array<[string, { inputSchema?: unknown }]>) {
      if (legacyKeys.has(name)) continue; // first registration is the legacy one
      const s = config.inputSchema as { shape?: Record<string, unknown> } | Record<string, unknown> | undefined;
      legacyKeys.set(name, Object.keys((s as { shape?: Record<string, unknown> })?.shape ?? s ?? {}));
    }
    spy.mockRestore();
    // Per verb: a tool reached by two verbs (crawl_site: read mode=site, data action=site) must
    // be fully declared on each, or the model never sees those options on the other verb.
    // read mode=site forces intent=markdown; these are crawl_site's data-intent knobs, which
    // that intent ignores (data action=site declares them).
    const intentOnly: Record<string, string[]> = {
      "hypercrawl_read->hypercrawl_crawl_site": ["needle", "maxUsd", "maxSlotSeconds"],
    };
    const missing: string[] = [];
    for (const [legacy, verb] of VERB_ROUTES) {
      const facade = FACADES.find((f) => f.name === verb)!;
      const keys = new Set([...Object.keys(facade.shape), ...(facade.injects?.[legacy] ?? []),
        ...(intentOnly[`${verb}->${legacy}`] ?? [])]);
      for (const key of legacyKeys.get(legacy) ?? []) if (!keys.has(key)) missing.push(`${verb}->${legacy}.${key}`);
    }
    expect([...new Set(missing)]).toEqual([]);
  });
});

describe("verb scopes", () => {
  it.each(VERB_ROUTES)("%s via %s takes the routed tool's scope", (legacy, verb, args) => {
    expect(toolScope(verb, args)).toBe(TOOL_SCOPES[legacy]);
  });

  it("an unroutable verb call needs the highest scope among its targets", () => {
    expect(toolScope("hypercrawl_session", { action: "bogus" })).toBe("admin");
    expect(toolScope("hypercrawl_watch", { action: "get", type: "schedule" })).toBe("admin");
    expect(toolScope("hypercrawl_status", { action: "bogus" })).toBe("admin");
  });

  it("a read-only status call stays read scope (the bridge calls hypercrawl_status by name)", () => {
    expect(toolScope("hypercrawl_status", {})).toBe("read");
    expect(toolScope("hypercrawl_status", undefined)).toBe("read");
  });
});

describe("legacy parity", () => {
  /** Calls whose result is deterministic with the stub deps (no network, no browser). */
  const PARITY: Array<[string, Record<string, unknown>, string, Record<string, unknown>]> = [
    ["hypercrawl_status", {}, "hypercrawl_status", {}],
    ["hypercrawl_setup", {}, "hypercrawl_status", { action: "setup" }],
    ["hypercrawl_metrics", {}, "hypercrawl_status", { action: "metrics" }],
    ["hypercrawl_speed", {}, "hypercrawl_status", { action: "speed" }],
    ["hypercrawl_tools", {}, "hypercrawl_status", { action: "tools" }],
    ["hypercrawl_tool_get", { domain: "e.test", tool: "t" }, "hypercrawl_status", { action: "tool", domain: "e.test", tool: "t" }],
    ["hypercrawl_extract", { url: "https://e.test/", domain: "e.test", tool: "t" }, "hypercrawl_data", { action: "extract", url: "https://e.test/", domain: "e.test", tool: "t" }],
    ["hypercrawl_generate", { url: "https://e.test/" }, "hypercrawl_data", { action: "generate", url: "https://e.test/" }],
    ["hypercrawl_generate_public", { url: "https://127.0.0.1/" }, "hypercrawl_data", { action: "generate", url: "https://127.0.0.1/", public: true }],
    ["hypercrawl_crawl_public", { url: "https://127.0.0.1/" }, "hypercrawl_read", { url: "https://127.0.0.1/", public: true }],
    ["hypercrawl_analyze", { url: "https://e.test/" }, "hypercrawl_data", { action: "inspect", url: "https://e.test/" }],
    ["hypercrawl_agent", { url: "https://x.test/", goal: "g" }, "hypercrawl_act", { action: "agent", url: "https://x.test/", goal: "g" }],
    ["hypercrawl_auth_list", {}, "hypercrawl_session", { action: "list" }],
    ["hypercrawl_auth_delete", { domain: "x.com" }, "hypercrawl_session", { action: "delete", domain: "x.com" }],
    ["hypercrawl_account_list", {}, "hypercrawl_session", { action: "list", kind: "account" }],
    ["hypercrawl_account_remove", { platform: "instagram", label: "a" }, "hypercrawl_session", { action: "delete", platform: "instagram", label: "a" }],
    ["hypercrawl_auth_login_status", { loginId: "nope" }, "hypercrawl_session", { action: "login_status", loginId: "nope" }],
    ["hypercrawl_browser_list", {}, "hypercrawl_session", { action: "list", kind: "browser" }],
    ["hypercrawl_browser_close", { sessionId: "gone" }, "hypercrawl_session", { action: "close", sessionId: "gone" }],
    ["hypercrawl_browser_screenshot", { sessionId: "gone" }, "hypercrawl_act", { action: "screenshot", sessionId: "gone" }],
    ["hypercrawl_browser_read_page", { sessionId: "gone" }, "hypercrawl_act", { action: "snapshot", sessionId: "gone" }],
    ["hypercrawl_schedule_list", {}, "hypercrawl_watch", { action: "list" }],
    ["hypercrawl_schedule_set_enabled", { scheduleId: RUN_ID, enabled: false }, "hypercrawl_watch", { action: "disable", scheduleId: RUN_ID }],
    ["hypercrawl_webhook_list", {}, "hypercrawl_watch", { action: "list", type: "webhook" }],
    ["hypercrawl_track_list", {}, "hypercrawl_watch", { action: "list", type: "track" }],
    ["hypercrawl_run_get", { runId: RUN_ID }, "hypercrawl_runs", { action: "get", runId: RUN_ID }],
    ["hypercrawl_run_list", {}, "hypercrawl_runs", { action: "list" }],
  ];

  it.each(PARITY)("%s and its verb return the identical result", async (legacy, legacyArgs, verb, verbArgs) => {
    const legacyClient = await connect("legacy");
    const verbClient = await connect(undefined);
    const strip = (r: unknown) => JSON.parse(JSON.stringify(r)) as unknown;
    const viaLegacy = strip(await legacyClient.callTool({ name: legacy, arguments: legacyArgs }));
    const viaVerb = strip(await verbClient.callTool({ name: verb, arguments: verbArgs }));
    expect(viaVerb).toEqual(viaLegacy);
  });
});

describe("act: verb-level write rules", () => {
  const plan = { url: "https://fixture.test/apply", filledFields: [], unmatchedProfileKeys: [], submitTarget: {}, screenshot: "" };
  const apply = { action: "apply", url: "https://fixture.test/apply", profile: { fields: { name: "Ada" } } };

  // The dry-run rule itself lives in hypercrawl_apply's handler (buildApplyConfig passes
  // confirm through); this is the end-to-end check that the verb keeps it. The verb's own
  // rules are the idempotencyKey cases below.
  it("reaches apply's dry-run unless confirm:true, with or without a key", async () => {
    const executeApplication = vi.fn(async (c: { confirm?: boolean }) => ({ mode: c.confirm === true ? "submitted" : "dry-run", plan, usdSpent: 0 }) as never);
    const client = await connect(undefined, { executeApplication });
    for (const extra of [{}, { confirm: false }, { idempotencyKey: "k-dry" }]) {
      const r = await client.callTool({ name: "hypercrawl_act", arguments: { ...apply, ...extra } });
      expect(r.isError).toBeFalsy();
      expect(textOf(r)).toContain("dry-run");
    }
    expect(executeApplication).toHaveBeenCalledTimes(3);
    for (const [c] of executeApplication.mock.calls) expect(c).not.toHaveProperty("confirm", true);
  });

  it("refuses confirm:true without an idempotencyKey", async () => {
    const executeApplication = vi.fn(async () => ({ mode: "submitted", plan, usdSpent: 0 }) as never);
    const client = await connect(undefined, { executeApplication });
    const r = await client.callTool({ name: "hypercrawl_act", arguments: { ...apply, confirm: true } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/idempotencyKey/);
    expect(executeApplication).not.toHaveBeenCalled();
  });

  it("submits once per idempotencyKey and replays the first result", async () => {
    const executeApplication = vi.fn(async () => ({ mode: "submitted", plan, usdSpent: 0 }) as never);
    const client = await connect(undefined, { executeApplication });
    const args = { ...apply, confirm: true, idempotencyKey: "k-1" };
    const [first, second] = await Promise.all([
      client.callTool({ name: "hypercrawl_act", arguments: args }),
      client.callTool({ name: "hypercrawl_act", arguments: args }),
    ]);
    const third = await client.callTool({ name: "hypercrawl_act", arguments: args });
    expect(executeApplication).toHaveBeenCalledTimes(1);
    expect(textOf(second)).toBe(textOf(first));
    expect(textOf(third)).toBe(textOf(first));
    const reused = await client.callTool({ name: "hypercrawl_act", arguments: { ...args, profile: { fields: { name: "Bob" } } } });
    expect(reused.isError).toBe(true);
    expect(textOf(reused)).toMatch(/idempotencyKey/);
    expect(executeApplication).toHaveBeenCalledTimes(1);
  });

  it("keeps a confirmed apply's key after it fails: a retry reports the earlier outcome as in doubt and does not submit again", async () => {
    let calls = 0;
    const executeApplication = vi.fn(async () => {
      calls++;
      throw new Error("browser crashed after the submit click");
    });
    const client = await connect(undefined, { executeApplication: executeApplication as never });
    const args = { ...apply, confirm: true, idempotencyKey: "k-crash" };
    const first = await client.callTool({ name: "hypercrawl_act", arguments: args });
    expect(first.isError).toBe(true);
    const retry = await client.callTool({ name: "hypercrawl_act", arguments: args });
    expect(retry.isError).toBe(true);
    expect(textOf(retry)).toMatch(/may (or may not )?have/i);
    expect(calls).toBe(1);
  });

  it("never evicts an in-flight confirmed call, however many keys follow it", async () => {
    // These 1,000 requests exercise the slot limit, not the runner's DNS.
    setEgressResolver(async () => [{ address: "93.184.216.34", family: 4 }]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let inflightCalls = 0;
    const executeApplication = vi.fn(async (c: { url?: string }) => {
      if (String(c.url).endsWith("/inflight")) {
        inflightCalls++;
        await gate;
      }
      return { mode: "submitted", plan, usdSpent: 0 } as never;
    });
    const client = await connect(undefined, { executeApplication: executeApplication as never });
    const inflight = { ...apply, url: "https://fixture.test/inflight", confirm: true, idempotencyKey: "k-inflight" };
    const first = client.callTool({ name: "hypercrawl_act", arguments: inflight });
    let again: typeof first;
    try {
      await vi.waitFor(() => expect(inflightCalls).toBe(1));
      for (let i = 0; i < 1000; i++) {
        await client.callTool({ name: "hypercrawl_act", arguments: { ...apply, url: `https://fixture.test/f${i}`, confirm: true, idempotencyKey: `k-fill-${i}` } });
      }
      again = client.callTool({ name: "hypercrawl_act", arguments: inflight });
    } finally {
      release();
    }
    const [a, b] = await Promise.all([first, again]);
    expect(inflightCalls).toBe(1);
    expect(textOf(b)).toBe(textOf(a));
  }, 60_000);

  it("hypercrawl_apply called directly with confirm:true and no key submits once per identical application", async () => {
    const executeApplication = vi.fn(async () => ({ mode: "submitted", plan, usdSpent: 0 }) as never);
    const client = await connect("agent", { executeApplication });
    const args = { url: "https://fixture.test/direct", profile: { fields: { name: "Ada" } }, confirm: true };
    const first = await client.callTool({ name: "hypercrawl_apply", arguments: args });
    const second = await client.callTool({ name: "hypercrawl_apply", arguments: args });
    expect(first.isError).toBeFalsy();
    expect(textOf(second)).toBe(textOf(first));
    expect(executeApplication).toHaveBeenCalledTimes(1);
    // A different application is a different submission.
    await client.callTool({ name: "hypercrawl_apply", arguments: { ...args, profile: { fields: { name: "Bob" } } } });
    expect(executeApplication).toHaveBeenCalledTimes(2);
  });

  it("does not cache a dry-run, so the same key can confirm after a preview", async () => {
    const executeApplication = vi.fn(async (c: { confirm?: boolean }) => ({ mode: c.confirm === true ? "submitted" : "dry-run", plan, usdSpent: 0 }) as never);
    const client = await connect(undefined, { executeApplication });
    await client.callTool({ name: "hypercrawl_act", arguments: { ...apply, idempotencyKey: "k-2" } });
    const r = await client.callTool({ name: "hypercrawl_act", arguments: { ...apply, confirm: true, idempotencyKey: "k-2" } });
    expect(r.isError).toBeFalsy();
    expect(executeApplication).toHaveBeenCalledTimes(2);
    expect(textOf(r)).toContain("submitted");
  });
});

describe("bridge contract", () => {
  const defaultFacades = () => FACADES.filter((f) => TOOLSETS.verbs!.includes(f.name));

  // packages/bridge mcp-gateway reads LinkedIn through the user's Chrome (approved-URL check,
  // navigation check, sanitised result) only for a call NAMED hypercrawl_linkedin_read. A verb
  // that routed there would reach the server-side handler instead (VM profile fallback).
  it("no default verb routes to hypercrawl_linkedin_read; it stays listed by name", () => {
    for (const f of defaultFacades()) expect({ verb: f.name, targets: f.targets }).not.toEqual(
      expect.objectContaining({ targets: expect.arrayContaining(["hypercrawl_linkedin_read"]) }));
    expect(TOOLSETS.verbs).toContain("hypercrawl_linkedin_read");
  });

  it("hypercrawl_read refuses mode=linkedin and never calls the LinkedIn reader", async () => {
    const route = routeToolCall("hypercrawl_read", { url: "https://www.linkedin.com/feed/", mode: "linkedin" });
    expect(route).toHaveProperty("error");
    const collectorRead = vi.fn(async () => { throw new Error("must not be called"); });
    const client = await connect(undefined, { collectorRead } as never);
    const r = await client.callTool({ name: "hypercrawl_read", arguments: { url: "https://www.linkedin.com/feed/", mode: "linkedin" } });
    expect(r.isError).toBe(true);
    expect(collectorRead).not.toHaveBeenCalled();
  });

  // The bridge treats a call named hypercrawl_status as stateless (no engine retained), so
  // nothing it routes to may fetch a page or touch a browser session.
  it("hypercrawl_status routes only to side-effect-free state reads", () => {
    const status = FACADES.find((f) => f.name === "hypercrawl_status")!;
    const stateReads = new Set([
      "hypercrawl_status", "hypercrawl_setup", "hypercrawl_metrics", "hypercrawl_events", "hypercrawl_speed",
      "hypercrawl_tools", "hypercrawl_tool_get", "hypercrawl_script_list",
    ]);
    expect(status.targets.filter((t) => !stateReads.has(t))).toEqual([]);
  });

  it("hypercrawl_status action=quality does not fetch the page", async () => {
    const fetchHtml = vi.fn(async () => "<html></html>");
    const client = await connect(undefined, { fetchHtml });
    const r = await client.callTool({ name: "hypercrawl_status", arguments: { action: "quality", url: "https://e.test/", domain: "e.test" } });
    expect(r.isError).toBe(true);
    expect(fetchHtml).not.toHaveBeenCalled();
  });
});

describe("legacy parity on success paths", () => {
  /** A fake browser whose every step returns a fixed value, shared by both servers. */
  function fakeStore() {
    const driver = {
      currentUrl: () => "https://e.test/",
      screenshot: async () => "iVBORw0KGgo=",
      readPage: async () => ({ url: "https://e.test/", elements: [{ ref: "r1", role: "button", name: "Go" }] }),
      listTabs: async () => [{ index: 0, url: "https://e.test/", active: true }],
      scroll: async (p: unknown) => ({ ok: true, p }),
      key: async (p: unknown) => ({ ok: true, p }),
    };
    return new BrowserSessionStore({ open: async () => ({ drivable: { page: {}, close: async () => {} }, driver }) as never, maxSessions: 2 });
  }

  it("browser steps through hypercrawl_act / hypercrawl_session return the legacy result", async () => {
    const browserSessions = fakeStore();
    closers.push(() => browserSessions.closeAll());
    const id = await browserSessions.open({}, "t");
    const legacy = await connect("legacy", { browserSessions });
    const verbs = await connect(undefined, { browserSessions });
    const cases: Array<[string, Record<string, unknown>, string, Record<string, unknown>]> = [
      ["hypercrawl_browser_screenshot", { sessionId: id }, "hypercrawl_act", { action: "screenshot", sessionId: id }],
      ["hypercrawl_browser_read_page", { sessionId: id }, "hypercrawl_act", { action: "snapshot", sessionId: id }],
      ["hypercrawl_browser_scroll", { sessionId: id, amount: 2 }, "hypercrawl_act", { action: "scroll", sessionId: id, amount: 2 }],
      ["hypercrawl_browser_key", { sessionId: id, key: "Enter" }, "hypercrawl_act", { action: "key", sessionId: id, key: "Enter" }],
      ["hypercrawl_browser_tab_list", { sessionId: id }, "hypercrawl_session", { action: "tabs", sessionId: id }],
    ];
    for (const [tool, args, verb, verbArgs] of cases) {
      const a = await legacy.callTool({ name: tool, arguments: args });
      const b = await verbs.callTool({ name: verb, arguments: verbArgs });
      expect({ tool, error: a.isError ?? false }).toEqual({ tool, error: false });
      expect(b).toEqual(a);
    }
  });

  it("generate (session fetch and public) through hypercrawl_data returns the legacy template", async () => {
    const generate = vi.fn(async ({ url }: { url: string }) => templateFor(url));
    const upsert = vi.fn(async () => {});
    const registry = { listAll: async () => [], findByDomain: async () => [], upsert } as never;
    const legacy = await connect("legacy", { generate, registry } as never);
    const verbs = await connect(undefined, { generate, registry } as never);
    const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["hypercrawl_generate", { url: "https://e.test/a" }, { action: "generate", url: "https://e.test/a" }],
      ["hypercrawl_generate_public", { url: "https://public.test/a" }, { action: "generate", url: "https://public.test/a", public: true }],
    ];
    for (const [tool, args, verbArgs] of cases) {
      const a = await legacy.callTool({ name: tool, arguments: args });
      const b = await verbs.callTool({ name: "hypercrawl_data", arguments: verbArgs });
      expect({ tool, error: a.isError ?? false }).toEqual({ tool, error: false });
      expect(textOf(a)).toContain("extract_title");
      expect(b).toEqual(a);
    }
    expect(generate).toHaveBeenCalledTimes(4);
    expect(upsert).toHaveBeenCalledTimes(4);
  });

  it("crawl_public through hypercrawl_read public:true returns the legacy markdown", async () => {
    const legacy = await connect("legacy");
    const verbs = await connect(undefined);
    const a = await legacy.callTool({ name: "hypercrawl_crawl_public", arguments: { url: "https://public.test/a" } });
    const b = await verbs.callTool({ name: "hypercrawl_read", arguments: { url: "https://public.test/a", public: true } });
    expect(a.isError ?? false).toBe(false);
    expect(textOf(a)).toContain("Fixture article");
    expect(b).toEqual(a);
  });
});
