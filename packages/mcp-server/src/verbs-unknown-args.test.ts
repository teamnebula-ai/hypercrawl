/**
 * The verbs refuse arguments they do not declare (Phase 8 C4): a typed
 * UNKNOWN_ARGUMENTS error that names the unknown keys and lists the valid ones,
 * instead of silently dropping them. Legacy tool names and the older `core`
 * facades keep today's behaviour (undeclared keys are accepted and ignored).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, type ServerDeps } from "./index.js";
import { BrowserSessionStore } from "./browser-sessions.js";
import { FACADES } from "./toolsets.js";
import { VERB_NAMES } from "./verbs.js";

const PUBLIC_HTML =
  "<html><head><title>Fixture</title></head><body><main><h1>Fixture article</h1>" +
  "<p>" + "A paragraph of readable public text for the fixture. ".repeat(12) + "</p></main></body></html>";
vi.mock("./public-fetch.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./public-fetch.js")>();
  return {
    ...real,
    fetchPublicText: async (raw: string, options?: { signal?: AbortSignal }) =>
      new URL(raw).hostname === "public.test" ? PUBLIC_HTML : real.fetchPublicText(raw, options),
  };
});

const store = new BrowserSessionStore({ open: async () => { throw new Error("no browser in tests"); }, maxSessions: 1 });
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

const RUN = { id: "11111111-1111-4111-8111-111111111111", kind: "crawl", status: "succeeded", datasetId: null, error: null, costUsd: 0 };

function deps(): ServerDeps {
  return {
    version: "test", tenantId: "t", fetchHtml: async () => "<html><body><h1>Hi</h1></body></html>",
    registry: { listAll: async () => [], findByDomain: async () => [] } as never,
    browserSessions: store,
    runTools: {
      tenantId: () => "t", knownKinds: ["crawl"],
      enqueueRun: vi.fn(async () => RUN), getRun: vi.fn(async () => RUN), listRuns: vi.fn(async () => [RUN]),
      getDataset: vi.fn(async () => ({ dataset: null, items: [] })),
      createSchedule: vi.fn(async () => ({ id: "s1" })), listSchedules: vi.fn(async () => [{ id: "s1" }]),
      setScheduleEnabled: vi.fn(async () => true), deleteSchedule: vi.fn(async () => true),
      createWebhook: vi.fn(async () => ({ id: "w1" })), listWebhooks: vi.fn(async () => [{ id: "w1" }]),
      setWebhookEnabled: vi.fn(async () => true), deleteWebhook: vi.fn(async () => true),
    } as never,
    authList: async () => [{ domain: "x.com", cookieCount: 2, savedAt: "2026-01-01" }],
    authDelete: async () => 1, accountList: async () => [], accountRemove: async () => 1,
    doctor: async () => ["llm: not configured"],
  } as ServerDeps;
}

async function connect(toolsets: string) {
  const server = createServer({ ...deps(), toolsets });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "unknown-args-test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  closers.push(() => Promise.all([client.close(), server.close()]));
  return client;
}

const textOf = (r: unknown) => ((r as { content: Array<{ text?: string }> }).content[0]?.text ?? "");

/** One cheap, otherwise valid call per verb (no browser, no network). */
const VALID: Record<(typeof VERB_NAMES)[number], Record<string, unknown>> = {
  hypercrawl_read: { url: "https://public.test/a", public: true },
  hypercrawl_data: { action: "quality", url: "https://e.test/", domain: "e.test" },
  hypercrawl_act: { action: "click", sessionId: "missing" },
  hypercrawl_find: { action: "map", url: "https://e.test/" },
  hypercrawl_session: { action: "list" },
  hypercrawl_watch: { action: "list", type: "schedule" },
  hypercrawl_runs: { action: "list" },
  hypercrawl_status: {},
};

describe("verbs refuse undeclared arguments", () => {
  it.each(VERB_NAMES.map((v) => [v] as const))("%s names the unknown keys and lists the valid ones", async (verb) => {
    const client = await connect("verbs");
    const r = await client.callTool({ name: verb, arguments: { ...VALID[verb], bogusKey: 1, other_thing: "x" } });
    expect(r.isError).toBe(true);
    const body = JSON.parse(textOf(r)) as { code: string; retryable: boolean; tool: string; unknown: string[]; valid: string[]; error: string };
    expect(body.code).toBe("UNKNOWN_ARGUMENTS");
    expect(body.retryable).toBe(false);
    expect(body.tool).toBe(verb);
    expect(body.unknown).toEqual(["bogusKey", "other_thing"]);
    // The valid list is the verb's declared keys (action included for multiplexed verbs).
    const facade = FACADES.find((f) => f.name === verb)!;
    for (const key of Object.keys(facade.shape)) expect(body.valid).toContain(key);
    if (facade.actions) expect(body.valid).toContain("action");
    expect(body.valid).not.toContain("bogusKey");
    expect(body.error).toContain("bogusKey");
    expect(body.error).toContain("other_thing");
  });

  it("refuses an undeclared option on a write action (runs start)", async () => {
    const client = await connect("verbs");
    const before = await client.callTool({ name: "hypercrawl_runs", arguments: { action: "start", kind: "crawl", priority: "high" } });
    expect(before.isError).toBe(true);
    expect(JSON.parse(textOf(before)).unknown).toEqual(["priority"]);
  });

  it("a key that belongs to another verb is refused, not dropped (e.g. query on read)", async () => {
    const client = await connect("verbs");
    const r = await client.callTool({ name: "hypercrawl_read", arguments: { url: "https://public.test/a", public: true, query: "x" } });
    expect(r.isError).toBe(true);
    expect(JSON.parse(textOf(r))).toMatchObject({ code: "UNKNOWN_ARGUMENTS", unknown: ["query"] });
  });

  it("valid calls still succeed, and read keeps its documented hidden budgetMs", async () => {
    const client = await connect("verbs");
    for (const verb of ["hypercrawl_read", "hypercrawl_session", "hypercrawl_runs", "hypercrawl_status"] as const) {
      const r = await client.callTool({ name: verb, arguments: VALID[verb] });
      expect(r.isError, `${verb}: ${textOf(r)}`).toBeFalsy();
    }
    const hidden = await client.callTool({ name: "hypercrawl_read", arguments: { ...VALID.hypercrawl_read, budgetMs: 20_000 } });
    expect(hidden.isError, textOf(hidden)).toBeFalsy();
  });
});

describe("legacy names keep today's behaviour", () => {
  it("legacy tools accept and ignore undeclared keys", async () => {
    const client = await connect("legacy");
    for (const [name, args] of [
      ["hypercrawl_auth_list", {}],
      ["hypercrawl_run_list", {}],
      ["hypercrawl_setup", {}],
    ] as const) {
      const plain = await client.callTool({ name, arguments: args });
      const extra = await client.callTool({ name, arguments: { ...args, bogusKey: 1 } });
      expect(extra.isError, `${name}: ${textOf(extra)}`).toBeFalsy();
      expect(textOf(extra)).toBe(textOf(plain));
    }
  });

  it("the older core facades accept and ignore undeclared keys", async () => {
    const client = await connect("core");
    const plain = await client.callTool({ name: "hypercrawl_auth", arguments: { action: "list" } });
    const extra = await client.callTool({ name: "hypercrawl_auth", arguments: { action: "list", bogusKey: 1 } });
    expect(extra.isError, textOf(extra)).toBeFalsy();
    expect(textOf(extra)).toBe(textOf(plain));
  });
});
