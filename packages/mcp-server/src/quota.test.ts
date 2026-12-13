import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { hasContainerRuntime, startRegistryTestDb, stopRegistryTestDb, type RegistryTestEnv } from "../../registry/src/test-helpers.js";
import { BrowserSessionStore } from "./browser-sessions.js";
import { handleRest } from "./rest-facade.js";
import {
  MemoryQuotaBackend, PostgresQuotaBackend, QuotaExceededError, TenantQuotas, admitMcp, admitRest,
  isQuotaExceeded, limitBrowserSessions, loadQuotaConfig, quotaGatedTransport, type QuotaLimits,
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
    expect(q.activeContexts("t")).toBe(0);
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
    expect(q.activeContexts("t")).toBe(3);
    const [first] = store.list("t");
    await store.close(first!.id, "t");
    expect(q.activeContexts("t")).toBe(2);
    t = 1000;
    await store.sweep();
    expect(q.activeContexts("t")).toBe(0);
    // Other tenants are unaffected.
    await store.open({}, "u");
    expect(q.activeContexts("u")).toBe(1);
    await store.closeAll();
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
});
