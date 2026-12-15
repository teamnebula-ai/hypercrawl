import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createServer, type ServerDeps } from "./index.js";
import { BrowserSessionStore } from "./browser-sessions.js";
import { FACADES, TOOLSETS, TOOL_SCOPES, facadeActionScopes, facadeRouteTarget, parseToolsets, toolScope } from "./toolsets.js";
import phase1 from "./phase1-tool-names.json" with { type: "json" };

const RUN_ID = "11111111-1111-4111-8111-111111111111";

function runToolsStub() {
  const run = { id: RUN_ID, kind: "crawl", status: "succeeded", datasetId: null, error: null, costUsd: 0 };
  return {
    tenantId: () => "t", knownKinds: ["crawl"],
    enqueueRun: vi.fn(async () => run), getRun: vi.fn(async () => run), listRuns: vi.fn(async () => [run]),
    getDataset: vi.fn(async () => ({ dataset: null, items: [] })),
    createSchedule: vi.fn(), listSchedules: vi.fn(async () => []), setScheduleEnabled: vi.fn(), deleteSchedule: vi.fn(),
    createWebhook: vi.fn(), listWebhooks: vi.fn(async () => []), setWebhookEnabled: vi.fn(), deleteWebhook: vi.fn(),
  };
}

const store = new BrowserSessionStore({ open: async () => { throw new Error("no browser in tests"); }, maxSessions: 1 });

async function connect(extra: Partial<ServerDeps> & { toolsets?: string } = {}) {
  const server = createServer({
    version: "test", tenantId: "t", fetchHtml: async () => "<html></html>",
    registry: { listAll: async () => [], findByDomain: async () => [] } as never,
    browserSessions: store, runTools: runToolsStub() as never, ...extra,
  } as ServerDeps);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "toolsets-test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, close: () => Promise.all([client.close(), server.close()]) };
}

const textOf = (r: unknown) => ((r as { content: Array<{ text?: string }> }).content[0]?.text ?? "");

describe("parseToolsets", () => {
  it("defaults to the verbs when unset or blank", () => {
    for (const v of [undefined, "", " , "]) {
      const s = parseToolsets(v);
      expect(s.all).toBe(false);
      expect([...s.names].sort()).toEqual([...TOOLSETS.verbs!].sort());
    }
  });

  it("unions toolsets, ignores case and spaces, accepts tool names and reports unknowns", () => {
    const s = parseToolsets(" Core ,browser, hypercrawl_map, nope ");
    expect(s.names.has("hypercrawl_browser")).toBe(true);
    expect(s.names.has("hypercrawl_browser_click")).toBe(true);
    expect(s.names.has("hypercrawl_map")).toBe(true);
    expect(s.unknown).toEqual(["nope"]);
  });

  it("treats all as everything and default as the verbs", () => {
    expect(parseToolsets("all").all).toBe(true);
    expect([...parseToolsets("default").names].sort()).toEqual([...TOOLSETS.verbs!].sort());
  });

  it("every Phase 1 tool belongs to some non-default toolset", () => {
    const members = new Set(Object.entries(TOOLSETS).filter(([k]) => k !== "core" && k !== "verbs").flatMap(([, v]) => v));
    expect(phase1.names.filter((n) => !members.has(n))).toEqual([]);
  });
});

describe("tool surface", () => {
  let saved: string | undefined;
  beforeEach(() => { saved = process.env.HYPERCRAWL_TOOLSETS; });
  afterEach(() => {
    if (saved === undefined) delete process.env.HYPERCRAWL_TOOLSETS;
    else process.env.HYPERCRAWL_TOOLSETS = saved;
    delete process.env.HYPERCRAWL_EVALUATE;
  });

  it("lists only the core tools when core is selected", async () => {
    const { client, close } = await connect({ toolsets: "core" });
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "hypercrawl_acquire", "hypercrawl_agent", "hypercrawl_auth", "hypercrawl_browser", "hypercrawl_crawl",
      "hypercrawl_data", "hypercrawl_extract", "hypercrawl_linkedin_read", "hypercrawl_platform", "hypercrawl_runs",
      "hypercrawl_search",
    ]);
    expect(names.length).toBeLessThanOrEqual(12);
    await close();
  });

  it("keeps every Phase 1 tool name under all", async () => {
    process.env.HYPERCRAWL_EVALUATE = "1";
    const { client, close } = await connect({ toolsets: "all" });
    const names = new Set((await client.listTools()).tools.map((t) => t.name));
    expect(phase1.names.filter((n) => !names.has(n))).toEqual([]);
    for (const f of FACADES) expect(names.has(f.name)).toBe(true);
    await close();
  });

  it("registers aliases only when their toolset is enabled", async () => {
    const { client, close } = await connect({ toolsets: "core,schedules" });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("hypercrawl_schedule_list");
    expect(names).not.toContain("hypercrawl_browser_click");
    const hidden = await client.callTool({ name: "hypercrawl_browser_close", arguments: { sessionId: "x" } }).catch((e: Error) => e);
    expect(hidden instanceof Error ? hidden.message : textOf(hidden)).toMatch(/not found/i);
    await close();
  });

  it("drops the run facade when no run store is wired", async () => {
    const { client, close } = await connect({ toolsets: "core", runTools: undefined });
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("hypercrawl_runs");
    await close();
  });

  it("warns once about unknown toolsets", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    await (await connect({ toolsets: "core,unknown-set-xyz" })).close();
    await (await connect({ toolsets: "core,unknown-set-xyz" })).close();
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("unknown-set-xyz"))).toHaveLength(1);
    warn.mockRestore();
  });
});

describe("facade routing", () => {
  it("routes browser actions to the same handler as the alias", async () => {
    const { client, close } = await connect({ toolsets: "all" });
    const viaFacade = await client.callTool({ name: "hypercrawl_browser", arguments: { action: "close", sessionId: "gone" } });
    const viaAlias = await client.callTool({ name: "hypercrawl_browser_close", arguments: { sessionId: "gone" } });
    expect(textOf(viaFacade)).toBe(textOf(viaAlias));
    expect(textOf(viaFacade)).toContain('no open browser session "gone"');
    await close();
  });

  it("re-validates routed arguments with the target schema (egress policy applies)", async () => {
    const { client, close } = await connect({ toolsets: "core" });
    const r = await client.callTool({
      name: "hypercrawl_browser", arguments: { action: "navigate", sessionId: "s", url: "http://169.254.169.254/latest" },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/Invalid arguments for hypercrawl_browser_navigate/);
    const missing = await client.callTool({ name: "hypercrawl_browser", arguments: { action: "close" } });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toMatch(/sessionId/);
    await close();
  });

  it("keeps the old single-purpose call shape for same-named facades", async () => {
    const { client, close } = await connect({ toolsets: "core" });
    const run = await client.callTool({ name: "hypercrawl_extract", arguments: { url: "https://example.com/", domain: "example.com", tool: "t" } });
    expect(textOf(run)).toContain("Tool t not found for example.com");
    const list = await client.callTool({ name: "hypercrawl_extract", arguments: { action: "list" } });
    expect(textOf(list)).toBe("No tools in registry.");
    await close();
  });

  it("routes auth and run actions", async () => {
    const authList = vi.fn(async () => [{ domain: "x.com", cookieCount: 1, savedAt: "now" }]);
    const runTools = runToolsStub();
    const { client, close } = await connect({ authList, runTools: runTools as never });
    expect(JSON.parse(textOf(await client.callTool({ name: "hypercrawl_auth", arguments: { action: "list" } })))).toHaveLength(1);
    const got = await client.callTool({ name: "hypercrawl_runs", arguments: { action: "get", runId: RUN_ID } });
    expect(JSON.parse(textOf(got)).id).toBe(RUN_ID);
    expect(runTools.getRun).toHaveBeenCalledWith("t", RUN_ID);
    await close();
  });

  it("rejects an unknown action", async () => {
    const { client, close } = await connect();
    const r = await client.callTool({ name: "hypercrawl_runs", arguments: { action: "explode" } }).catch((e: Error) => e);
    expect(r instanceof Error ? r.message : textOf(r)).toMatch(/action/);
    await close();
  });
});

describe("same-named facades stay backwards compatible", () => {
  it("accept every argument the Phase 1 tool accepted", () => {
    const spy = vi.spyOn(McpServer.prototype, "registerTool");
    createServer({
      version: "test", tenantId: "t", fetchHtml: async () => "", registry: {} as never, browserSessions: store, toolsets: "all",
    } as ServerDeps);
    const keysOf = (schema: unknown): string[] => {
      const s = schema as { shape?: Record<string, unknown> } | Record<string, unknown> | undefined;
      if (!s) return [];
      return Object.keys((s as { shape?: Record<string, unknown> }).shape ?? s);
    };
    const seen = new Map<string, string[][]>();
    for (const [name, config] of spy.mock.calls as unknown as Array<[string, { inputSchema?: unknown }]>) {
      seen.set(name, [...(seen.get(name) ?? []), keysOf(config.inputSchema)]);
    }
    spy.mockRestore();
    const sameNamed = FACADES.filter((f) => (seen.get(f.name)?.length ?? 0) > 1);
    expect(sameNamed.map((f) => f.name).sort()).toEqual([
      "hypercrawl_acquire", "hypercrawl_agent", "hypercrawl_crawl", "hypercrawl_data",
      "hypercrawl_extract", "hypercrawl_platform", "hypercrawl_search", "hypercrawl_status",
    ]);
    for (const f of sameNamed) {
      const [legacy, facade] = seen.get(f.name)!;
      expect({ tool: f.name, missing: legacy!.filter((k) => !facade!.includes(k)) }).toEqual({ tool: f.name, missing: [] });
    }
  });
});

describe("explicit tool scopes", () => {
  afterEach(() => {
    delete process.env.HYPERCRAWL_EVALUATE;
  });

  it("every tool listed with HYPERCRAWL_TOOLSETS=all, and every registration, has an explicit scope", async () => {
    process.env.HYPERCRAWL_EVALUATE = "1";
    const spy = vi.spyOn(McpServer.prototype, "registerTool");
    const { client, close } = await connect({ toolsets: "all" });
    const listed = (await client.listTools()).tools.map((t) => t.name);
    const registered = (spy.mock.calls as unknown as Array<[string]>).map(([n]) => n);
    spy.mockRestore();
    await close();
    const facadeNames = new Set(FACADES.map((f) => f.name));
    for (const name of new Set([...listed, ...registered, ...phase1.names])) {
      if (facadeNames.has(name)) {
        // A facade's scope comes from its routed targets, which must all be classified.
        for (const t of FACADES.find((f) => f.name === name)!.targets) {
          expect({ facade: name, target: t, scope: TOOL_SCOPES[t] }).toEqual({ facade: name, target: t, scope: expect.stringMatching(/^(read|run|admin)$/) });
        }
      } else {
        expect({ name, scope: TOOL_SCOPES[name] }).toEqual({ name, scope: expect.stringMatching(/^(read|run|admin)$/) });
      }
      expect({ name, scope: toolScope(name, {}) }).toEqual({ name, scope: expect.stringMatching(/^(read|run|admin)$/) });
    }
  });

  it("every facade action takes exactly the routed tool's scope", () => {
    for (const f of FACADES) {
      for (const [action, scope] of Object.entries(facadeActionScopes(f))) {
        const target = facadeRouteTarget(f, { action });
        expect(target).toBeDefined();
        expect({ facade: f.name, action, scope }).toEqual({ facade: f.name, action, scope: TOOL_SCOPES[target!] });
        expect(toolScope(f.name, { action })).toBe(TOOL_SCOPES[target!]);
      }
    }
    // Mode-style facades: each mode resolves to its target's scope.
    for (const mode of ["page", "public", "site", "map"]) {
      const crawl = FACADES.find((f) => f.name === "hypercrawl_crawl")!;
      expect(toolScope("hypercrawl_crawl", { url: "https://e.test", mode })).toBe(TOOL_SCOPES[facadeRouteTarget(crawl, { mode })!]);
    }
  });

  it("an unknown tool has no scope (the gate fails closed); a facade with a bad action takes its highest target scope", () => {
    expect(toolScope("hypercrawl_brand_new_tool")).toBeUndefined();
    expect(toolScope("toString")).toBeUndefined();
    expect(toolScope("hypercrawl_auth", { action: "bogus" })).toBe("admin");
    expect(toolScope("hypercrawl_browser", { action: "bogus" })).toBe("run");
    expect(toolScope("hypercrawl_runs", {})).toBe("run");
  });
});

describe("HYPERCRAWL_TOOLSETS config default", () => {
  it("matches the runtime default toolset, so docs/CONFIG.md and .env.example tell the truth", async () => {
    const { ENV_VARS } = await import("@hypercrawl/shared");
    const { DEFAULT_TOOLSETS } = await import("./toolsets.js");
    expect(ENV_VARS.HYPERCRAWL_TOOLSETS.default).toBe(DEFAULT_TOOLSETS.join(","));
  });
});
