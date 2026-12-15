import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { hasContainerRuntime, startRegistryTestDb, stopRegistryTestDb, type RegistryTestEnv } from "../../registry/src/test-helpers.js";
import { BrowserSessionStore } from "./browser-sessions.js";
import { handleRest } from "./rest-facade.js";
import { withAccountBrowser, type AccountBrowserDeps } from "./account-browser.js";
import { BROWSER_KINDS, setBrowserContextGate, type BrowserKind } from "./browser-gate.js";
import { createServer, type ServerDeps } from "./index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  MemoryQuotaBackend, PostgresQuotaBackend, QuotaExceededError, TenantQuotas, admitMcp, admitRest,
  installBrowserContextQuota, isQuotaExceeded, limitBrowserSessions, loadQuotaConfig, quotaGatedTransport, type QuotaLimits,
} from "./quota.js";

const limits = (l: Partial<QuotaLimits>): QuotaLimits => ({ requestsPerMinute: 0, burst: 0, maxBrowserContexts: 0, usdPerDay: 0, ...l });

describe("loadQuotaConfig", () => {
  it("reads defaults and per-tenant overrides from env; 0 means unlimited", () => {
    const c = loadQuotaConfig({
      HYPERCRAWL_QUOTA_REQUESTS_PER_MINUTE: "120",
      HYPERCRAWL_QUOTA_BROWSER_CONTEXTS: "3",
      HYPERCRAWL_QUOTA_USD_PER_DAY: "2.5",
      HYPERCRAWL_QUOTA_OVERRIDES: '{"acme":{"requestsPerMinute":600,"usdPerDay":25,"bogus":1,"burst":-3}}',
    });
    expect(c.defaults).toEqual({ requestsPerMinute: 120, burst: 0, maxBrowserContexts: 3, usdPerDay: 2.5 });
    expect(c.overrides).toEqual({ acme: { requestsPerMinute: 600, usdPerDay: 25 } });
    expect(loadQuotaConfig({}).defaults).toEqual(limits({}));
    expect(loadQuotaConfig({}).contextLeaseMs).toBe(60_000);
    expect(loadQuotaConfig({ HYPERCRAWL_QUOTA_CONTEXT_LEASE_MS: "15000" }).contextLeaseMs).toBe(15_000);
    expect(() => loadQuotaConfig({ HYPERCRAWL_QUOTA_OVERRIDES: "[1]" })).toThrow(/JSON object/);
  });
});

describe("requests per minute (token bucket, memory)", () => {
  it("admits a burst, refuses with Retry-After, refills over time", async () => {
    let now = 1_000_000;
    const q = new TenantQuotas({ now: () => now, defaults: limits({ requestsPerMinute: 60, burst: 3 }) });
    for (let i = 0; i < 3; i++) expect(await q.admitRequest("t")).toBeNull();
    const refused = await q.admitRequest("t");
    expect(refused).toBeInstanceOf(QuotaExceededError);
    expect(refused!.kind).toBe("requests_per_minute");
    expect(refused!.retryAfterSec).toBe(1);
    now += 1000;                                   // 60/min = one token per second
    expect(await q.admitRequest("t")).toBeNull();
    expect(await q.admitRequest("t")).not.toBeNull();
    // Another tenant has its own bucket.
    expect(await q.admitRequest("other")).toBeNull();
  });

  it("admits exactly the bucket size under concurrent requests", async () => {
    const q = new TenantQuotas({ now: () => 5_000, defaults: limits({ requestsPerMinute: 10 }) });
    const results = await Promise.all(Array.from({ length: 50 }, () => q.admitRequest("t")));
    expect(results.filter((r) => r === null)).toHaveLength(10);
    expect(results.filter((r) => r !== null).every((r) => r!.status === 429)).toBe(true);
  });

  it("override precedence: stored row > env override > default", async () => {
    const backend = new MemoryQuotaBackend();
    backend.overrides = async (tenant: string) => (tenant === "db" ? { requestsPerMinute: 7 } : null);
    const q = new TenantQuotas({ backend, defaults: limits({ requestsPerMinute: 1 }), overrides: { env: { requestsPerMinute: 5 }, db: { requestsPerMinute: 5 } } });
    expect((await q.limitsFor("plain")).requestsPerMinute).toBe(1);
    expect((await q.limitsFor("env")).requestsPerMinute).toBe(5);
    expect((await q.limitsFor("db")).requestsPerMinute).toBe(7);
  });

  it("fails open when the store is down", async () => {
    const backend = new MemoryQuotaBackend();
    backend.takeToken = async () => { throw new Error("db down"); };
    const errors: unknown[] = [];
    const q = new TenantQuotas({ backend, defaults: limits({ requestsPerMinute: 1 }), onError: (e) => errors.push(e) });
    expect(await q.admitRequest("t")).toBeNull();
    expect(errors).toHaveLength(1);
  });
});

describe("USD per day", () => {
  it("tracks spend, refuses at the cap until 00:00 UTC, and reports what is left", async () => {
    let now = Date.UTC(2026, 11, 12, 23, 0, 0);
    const q = new TenantQuotas({ now: () => now, defaults: limits({ usdPerDay: 1 }) });
    expect(await q.remainingUsd("t")).toBe(1);
    await q.recordSpend("t", 0.4);
    expect(await q.remainingUsd("t")).toBeCloseTo(0.6);
    await q.recordSpend("t", 0.6);
    const refused = await q.checkSpend("t");
    expect(refused?.kind).toBe("usd_per_day");
    expect(refused?.retryAfterSec).toBe(3600);
    await expect(q.remainingUsd("t")).rejects.toSatisfy(isQuotaExceeded);
    now = Date.UTC(2026, 11, 13, 0, 0, 1);       // next UTC day
    expect(await q.remainingUsd("t")).toBe(1);
    expect(await new TenantQuotas().remainingUsd("t")).toBeUndefined();
  });
});

describe("browser contexts", () => {
  it("fails fast for sessions and queues rendered fetches until a slot frees", async () => {
    const q = new TenantQuotas({ defaults: limits({ maxBrowserContexts: 2 }), contextWaitMs: 1000 });
    const r1 = await q.acquireContext("t");
    const r2 = await q.acquireContext("t");
    await expect(q.acquireContext("t")).rejects.toMatchObject({ kind: "browser_contexts", status: 429 });
    expect(await q.contextsFull("t")).not.toBeNull();
    const waiting = q.withContext("t", async () => "rendered");
    setTimeout(r1, 20);
    expect(await waiting).toBe("rendered");
    r2(); r2();                                     // idempotent release
    expect(await q.activeContexts("t")).toBe(0);
  });

  it("times out a queued render with a quota error", async () => {
    const q = new TenantQuotas({ defaults: limits({ maxBrowserContexts: 1 }), contextWaitMs: 30 });
    const held = await q.acquireContext("t");
    await expect(q.withContext("t", async () => "x")).rejects.toSatisfy(isQuotaExceeded);
    held();
  });

  it("never exceeds the limit under concurrent session opens, and releases on close and sweep", async () => {
    let t = 0;
    const store = new BrowserSessionStore({
      open: async () => ({ drivable: { close: async () => undefined }, driver: { currentUrl: () => "about:blank" } }) as never,
      maxSessions: 50, ttlMs: 10, now: () => t,
    });
    const q = new TenantQuotas({ defaults: limits({ maxBrowserContexts: 3 }) });
    limitBrowserSessions(store, q);
    const opens = await Promise.allSettled(Array.from({ length: 20 }, () => store.open({}, "t")));
    expect(opens.filter((o) => o.status === "fulfilled")).toHaveLength(3);
    expect(await q.activeContexts("t")).toBe(3);
    const [first] = store.list("t");
    await store.close(first!.id, "t");
    expect(await q.activeContexts("t")).toBe(2);
    t = 1000;
    await store.sweep();
    expect(await q.activeContexts("t")).toBe(0);
    // Other tenants are unaffected.
    await store.open({}, "u");
    expect(await q.activeContexts("u")).toBe(1);
    await store.closeAll();
  });
  it("a context lease expires when its holder stops renewing (crashed replica)", async () => {
    let t = 0;
    const backend = new MemoryQuotaBackend(() => t);
    const crashed = new TenantQuotas({ backend, now: () => t, defaults: limits({ maxBrowserContexts: 1 }), contextLeaseMs: 1_000 });
    const other = new TenantQuotas({ backend, now: () => t, defaults: limits({ maxBrowserContexts: 1 }), contextLeaseMs: 1_000 });
    await crashed.acquireContext("t", { kind: "agent" });
    crashed.dispose({ release: false });
    await expect(other.acquireContext("t")).rejects.toMatchObject({ kind: "browser_contexts" });
    t = 1_001;
    const release = await other.acquireContext("t", { kind: "apply" });
    expect(await other.activeContexts("t")).toBe(1);
    release();
    await new Promise((r) => setImmediate(r));
    expect(await other.activeContexts("t")).toBe(0);
  });
});

describe("browser contexts cover every kind of browser", () => {
  afterEach(() => setBrowserContextGate(undefined));

  it("knows every browser kind the server opens", () => {
    expect([...BROWSER_KINDS].sort()).toEqual(["account", "agent", "apply", "render", "session"]);
  });

  async function connect(deps: Partial<ServerDeps>): Promise<Client> {
    const server = createServer({ version: "test", tenantId: "t", registry: {} as never, fetchHtml: async () => "", ...deps } as ServerDeps);
    const client = new Client({ name: "t", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    return client;
  }
  const agentResult = { data: null, transcript: [], finalUrl: "", finalMarkdown: "", stoppedReason: "finished", steps: 1, usdSpent: 0 };
  const applyResult = { mode: "dry-run", plan: { url: "https://x.test/", filledFields: [], unmatchedProfileKeys: [], submitTarget: {}, screenshot: "" }, screenshot: "" };

  it("agent and apply runs (both drivers) and account browsers each hold a context while open", async () => {
    const seen: Array<{ kind: BrowserKind; tenantId: string; open: number }> = [];
    let open = 0;
    setBrowserContextGate(async (kind, tenantId) => {
      open++;
      seen.push({ kind, tenantId, open });
      return () => { open--; };
    });
    let insideAgent = -1;
    let insideApply = -1;
    let insideVision = -1;
    const client = await connect({
      runAgent: async () => { insideAgent = open; return agentResult as never; },
      runVisionLoop: async () => { insideVision = open; return { stoppedReason: "end_turn", steps: 1, usdSpent: 0, finalUrl: "", finalText: "", transcript: [] } as never; },
      executeApplication: async () => { insideApply = open; return applyResult as never; },
    });
    await client.callTool({ name: "hypercrawl_agent", arguments: { url: "https://x.test/", goal: "g" } });
    await client.callTool({ name: "hypercrawl_agent", arguments: { url: "https://x.test/", goal: "g", driver: "vision" } });
    await client.callTool({ name: "hypercrawl_apply", arguments: { url: "https://x.test/", profile: { fields: { name: "Ada" } } } });
    expect([insideAgent, insideVision, insideApply]).toEqual([1, 1, 1]);
    expect(open).toBe(0);

    const page = { url: () => "https://www.instagram.com/", content: async () => "<main>feed</main>" };
    const deps: AccountBrowserDeps = {
      store: {
        get: async () => ({ id: "acc-1", platform: "instagram", label: "l", externalOrgId: "o", health: "healthy", proxyUrl: "http://p:1" }) as never,
        getSession: async () => ({ cookies: [{ name: "sessionid", value: "s" }], origins: [] }) as never,
        markVerified: vi.fn(async () => {}), markLoginRequired: vi.fn(async () => {}), refreshSession: vi.fn(async () => 1),
      },
      lock: async (_k, fn) => ({ busy: false, value: await fn() }),
      open: vi.fn(async () => ({ page, close: async () => {}, cookies: async () => [] as never })),
      now: () => 1_000,
    };
    let insideAccount = -1;
    await withAccountBrowser(deps, "acct-tenant", "acc-1", async () => { insideAccount = open; return 1; }, () => "ok");
    expect(insideAccount).toBe(1);
    expect(open).toBe(0);
    expect(seen.map((s) => s.kind)).toEqual(["agent", "agent", "apply", "account"]);
    expect(seen.map((s) => s.tenantId)).toEqual(["t", "t", "t", "acct-tenant"]);
  });

  it("the tenant's context limit refuses an agent run while its other browsers are open", async () => {
    const q = new TenantQuotas({ defaults: limits({ maxBrowserContexts: 1 }), contextWaitMs: 20 });
    installBrowserContextQuota(q);
    const held = await q.acquireContext("t", { kind: "session" });
    const runAgent = vi.fn(async () => agentResult as never);
    const client = await connect({ runAgent });
    const res = await client.callTool({ name: "hypercrawl_agent", arguments: { url: "https://x.test/", goal: "g" } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("quota_exceeded");
    expect(runAgent).not.toHaveBeenCalled();
    held();
    const ok = await client.callTool({ name: "hypercrawl_agent", arguments: { url: "https://x.test/", goal: "g" } });
    expect(ok.isError).toBeFalsy();
    expect(runAgent).toHaveBeenCalledTimes(1);
    expect(await q.activeContexts("t")).toBe(0);
  });
});

describe("admission per surface", () => {
  const body = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

  it("MCP: spend tools are refused once the day is spent; free tools still work", async () => {
    const q = new TenantQuotas({ defaults: limits({ usdPerDay: 0.1 }) });
    await q.recordSpend("t", 0.1);
    expect((await admitMcp(q, "t", body("hypercrawl_acquire", { url: "https://x.test" })))?.kind).toBe("usd_per_day");
    expect(await admitMcp(q, "t", body("hypercrawl_browser_list"))).toBeNull();
  });

  it("MCP: a session open is refused while the tenant is at its context limit", async () => {
    const q = new TenantQuotas({ defaults: limits({ maxBrowserContexts: 1 }) });
    const held = await q.acquireContext("t");
    expect((await admitMcp(q, "t", body("hypercrawl_browser", { action: "open" })))?.kind).toBe("browser_contexts");
    expect(await admitMcp(q, "t", body("hypercrawl_browser", { action: "list" }))).toBeNull();
    held();
  });

  it("MCP: verbs are admitted by the tool they route to", async () => {
    const q = new TenantQuotas({ defaults: limits({ usdPerDay: 0.1, maxBrowserContexts: 1 }) });
    await q.recordSpend("t", 0.1);
    for (const [name, args] of [
      ["hypercrawl_read", { url: "https://x.test" }],
      ["hypercrawl_act", { action: "agent", url: "https://x.test", goal: "g" }],
      ["hypercrawl_act", { action: "apply", url: "https://x.test", profile: { fields: {} } }],
      ["hypercrawl_data", { action: "acquire", url: "https://x.test" }],
      ["hypercrawl_find", { action: "platform", platform: "reddit", query: "x" }],
    ] as const) {
      expect({ name, args, kind: (await admitMcp(q, "t", body(name, args)))?.kind }).toEqual({ name, args, kind: "usd_per_day" });
    }
    expect(await admitMcp(q, "t", body("hypercrawl_status", {}))).toBeNull();
    expect(await admitMcp(q, "t", body("hypercrawl_session", { action: "list" }))).toBeNull();
    const fresh = new TenantQuotas({ defaults: limits({ maxBrowserContexts: 1 }) });
    const held = await fresh.acquireContext("t");
    expect((await admitMcp(fresh, "t", body("hypercrawl_session", { action: "open", url: "https://x.test" })))?.kind).toBe("browser_contexts");
    expect(await admitMcp(fresh, "t", body("hypercrawl_session", { action: "close", sessionId: "s" }))).toBeNull();
    held();
  });

  it("REST: the facade answers 429 with Retry-After from the admit hook", async () => {
    const q = new TenantQuotas({ defaults: limits({ requestsPerMinute: 1 }) });
    const deps = {
      resolveTenant: async () => ({ tenantId: "t" }),
      accounts: async () => ({ pools: [] }),
      admit: (tenantId: string, method: string, path: string) => admitRest(q, tenantId, method, path),
    } as unknown as Parameters<typeof handleRest>[1];
    const req = { method: "GET", path: "/v1/accounts", headers: { authorization: "Bearer k" }, body: undefined };
    expect((await handleRest(req, deps)).status).toBe(200);
    const refused = await handleRest(req, deps);
    expect(refused.status).toBe(429);
    expect(refused.headers?.["retry-after"]).toBe("60");
    expect(refused.json).toMatchObject({ error: "quota_exceeded", kind: "requests_per_minute" });
  });

  it("stdio: a refused tools/call gets a tool error and never reaches the server", async () => {
    const sent: JSONRPCMessage[] = [];
    const inner = {
      start: async () => undefined,
      send: async (m: JSONRPCMessage) => { sent.push(m); },
      close: async () => undefined,
    } as Transport;
    const q = new TenantQuotas({ defaults: limits({ requestsPerMinute: 1 }) });
    const gated = quotaGatedTransport(inner, q, () => "t");
    const seen: JSONRPCMessage[] = [];
    gated.onmessage = (m) => { seen.push(m); };
    await gated.start();
    inner.onmessage!(body("hypercrawl_fetch") as JSONRPCMessage);
    inner.onmessage!({ jsonrpc: "2.0", method: "notifications/initialized" } as JSONRPCMessage);
    inner.onmessage!({ ...body("hypercrawl_fetch"), id: 2 } as JSONRPCMessage);
    await new Promise((r) => setTimeout(r, 10));
    expect(seen.map((m) => (m as { method: string }).method)).toEqual(["tools/call", "notifications/initialized"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ id: 2, result: { isError: true } });
    expect(JSON.stringify(sent[0])).toContain("quota_exceeded");
  });
});

const RUN_PG = hasContainerRuntime();

describe.skipIf(!RUN_PG)("Postgres quota store (shared across replicas)", () => {
  let env: RegistryTestEnv | undefined;
  beforeAll(async () => { env = await startRegistryTestDb(["acme", "other"]); }, 240_000);
  afterAll(async () => { await stopRegistryTestDb(env); });

  it("two replicas sharing the bucket admit exactly the burst under concurrency", async () => {
    // Two enforcers = two replicas; one table row is the shared bucket.
    const replicaA = new TenantQuotas({ backend: new PostgresQuotaBackend(), defaults: limits({ requestsPerMinute: 6, burst: 12 }) });
    const replicaB = new TenantQuotas({ backend: new PostgresQuotaBackend(), defaults: limits({ requestsPerMinute: 6, burst: 12 }) });
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? replicaA : replicaB).admitRequest("acme")));
    expect(results.filter((r) => r === null)).toHaveLength(12);
    const refused = results.find((r) => r !== null)!;
    expect(refused.retryAfterSec).toBeGreaterThanOrEqual(1);
    expect(refused.retryAfterSec).toBeLessThanOrEqual(10);
    expect(await replicaA.admitRequest("other")).toBeNull();
  });

  it("daily spend sums the acquire ledger and today's run costs across replicas", async () => {
    const a = new TenantQuotas({ backend: new PostgresQuotaBackend(), defaults: limits({ usdPerDay: 1 }) });
    const b = new TenantQuotas({ backend: new PostgresQuotaBackend(), defaults: limits({ usdPerDay: 1 }) });
    await Promise.all([a.recordSpend("acme", 0.25), b.recordSpend("acme", 0.25)]);
    await env!.admin.query("INSERT INTO hypercrawl.runs(tenant_id, kind, status, cost_usd, finished_at) VALUES ('acme', 'crawl', 'succeeded', 0.3, now())");
    await env!.admin.query("INSERT INTO hypercrawl.runs(tenant_id, kind, status, cost_usd, finished_at) VALUES ('acme', 'crawl', 'succeeded', 9, now() - interval '2 days')");
    await env!.admin.query("INSERT INTO hypercrawl.runs(tenant_id, kind, status, cost_usd, finished_at) VALUES ('other', 'crawl', 'succeeded', 9, now())");
    expect(await a.remainingUsd("acme")).toBeCloseTo(0.2);
    await b.recordSpend("acme", 0.2);
    expect((await a.checkSpend("acme"))?.kind).toBe("usd_per_day");
    // Tenant isolation: "other" pays for its own runs only.
    await expect(a.remainingUsd("other")).rejects.toSatisfy(isQuotaExceeded);
  });

  it("reads per-tenant overrides from hypercrawl.tenant_quotas", async () => {
    await env!.admin.query("INSERT INTO hypercrawl.tenant_quotas(tenant_id, requests_per_minute, usd_per_day) VALUES ('other', 2, 5)");
    const q = new TenantQuotas({ backend: new PostgresQuotaBackend(), defaults: limits({ requestsPerMinute: 100, maxBrowserContexts: 4 }) });
    expect(await q.limitsFor("other")).toEqual({ requestsPerMinute: 2, burst: 0, maxBrowserContexts: 4, usdPerDay: 5 });
    expect((await q.limitsFor("acme")).requestsPerMinute).toBe(100);
  });
  it("two replicas share one browser-context limit", async () => {
    const a = new TenantQuotas({ backend: new PostgresQuotaBackend(), defaults: limits({ maxBrowserContexts: 3 }) });
    const b = new TenantQuotas({ backend: new PostgresQuotaBackend(), defaults: limits({ maxBrowserContexts: 3 }) });
    const ra1 = await a.acquireContext("acme", { kind: "render" });
    await a.acquireContext("acme", { kind: "agent" });
    await b.acquireContext("acme", { kind: "account" });
    await expect(b.acquireContext("acme", { kind: "apply" })).rejects.toMatchObject({ kind: "browser_contexts" });
    await expect(a.acquireContext("acme")).rejects.toMatchObject({ kind: "browser_contexts" });
    expect(await a.activeContexts("acme")).toBe(3);
    expect(await b.activeContexts("acme")).toBe(3);
    expect((await b.contextsFull("acme"))?.kind).toBe("browser_contexts");
    // Another tenant has its own limit.
    expect(await b.activeContexts("other")).toBe(0);
    await b.acquireContext("other");
    ra1();
    await vi.waitFor(async () => expect(await b.activeContexts("acme")).toBe(2));
    await b.acquireContext("acme", { kind: "apply" });
    const kinds = await env!.admin.query("SELECT kind FROM hypercrawl.tenant_browser_contexts WHERE tenant_id = 'acme' ORDER BY kind");
    expect(kinds.rows.map((r) => r.kind)).toEqual(["account", "agent", "apply"]);
    a.dispose(); b.dispose();
    await vi.waitFor(async () => expect(await b.activeContexts("acme")).toBe(0));
  });

  it("concurrent acquires on two replicas never exceed the shared limit", async () => {
    const a = new TenantQuotas({ backend: new PostgresQuotaBackend(), defaults: limits({ maxBrowserContexts: 3 }) });
    const b = new TenantQuotas({ backend: new PostgresQuotaBackend(), defaults: limits({ maxBrowserContexts: 3 }) });
    const got = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).acquireContext("acme", { kind: "render" })));
    expect(got.filter((g) => g.status === "fulfilled")).toHaveLength(3);
    expect(await a.activeContexts("acme")).toBe(3);
    a.dispose(); b.dispose();
    await vi.waitFor(async () => expect(await a.activeContexts("acme")).toBe(0));
  });

  it("a waiting acquire on one replica gets the slot another replica frees", async () => {
    const a = new TenantQuotas({ backend: new PostgresQuotaBackend(), defaults: limits({ maxBrowserContexts: 1 }) });
    const b = new TenantQuotas({ backend: new PostgresQuotaBackend(), defaults: limits({ maxBrowserContexts: 1 }), contextWaitMs: 5_000 });
    const held = await a.acquireContext("acme", { kind: "session" });
    const waiting = b.withContext("acme", async () => "rendered");
    setTimeout(held, 200);
    expect(await waiting).toBe("rendered");
    a.dispose(); b.dispose();
  });

  it("a crashed replica's contexts are reclaimed after the lease TTL; a live one keeps renewing", async () => {
    const lease = { contextLeaseMs: 400 };
    const crashed = new TenantQuotas({ backend: new PostgresQuotaBackend(), defaults: limits({ maxBrowserContexts: 2 }), ...lease });
    const live = new TenantQuotas({ backend: new PostgresQuotaBackend(), defaults: limits({ maxBrowserContexts: 2 }), ...lease });
    await crashed.acquireContext("acme", { kind: "agent" });
    await live.acquireContext("acme", { kind: "render" });
    crashed.dispose({ release: false });           // process gone: no release, no renewal
    await expect(live.acquireContext("acme")).rejects.toMatchObject({ kind: "browser_contexts" });
    await new Promise((r) => setTimeout(r, 1_000));  // 2.5 lease lengths
    // The crashed replica's slot is free again; the live replica's renewed lease still counts.
    expect(await live.activeContexts("acme")).toBe(1);
    await live.acquireContext("acme", { kind: "apply" });
    await expect(live.acquireContext("acme")).rejects.toMatchObject({ kind: "browser_contexts" });
    live.dispose();
  });
});
