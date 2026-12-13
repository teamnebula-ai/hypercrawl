/**
 * Two HTTP MCP server instances in one process, sharing a session-owner store,
 * behave as two replicas behind a round-robin load balancer:
 * - protocol state: `initialize` on A, `tools/list` and `tools/call` on B (stateless);
 * - a browser session opened on A continues on B (B forwards to A), and closes from B;
 * - quotas: a forwarded request carrying the replica secret is not counted twice.
 * Also measures the added per-request latency of routing (p50/p95).
 * The Postgres variant runs the same flow on hypercrawl.mcp_session_owners.
 */
import { createServer as createHttpServer, type Server } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BrowserSessionStore } from "../../mcp-server/src/browser-sessions.js";
import { createHttpRequestServerFactory } from "../../mcp-server/src/index.js";
import { TenantQuotas } from "../../mcp-server/src/quota.js";
import { currentTenant, runWithTenant } from "../../mcp-server/src/tenant-context.js";
import { hasContainerRuntime, startRegistryTestDb, stopRegistryTestDb, type RegistryTestEnv } from "../../registry/src/test-helpers.js";
import { createMcpQuotaGate } from "./http-quota-gate.js";
import { createStatelessHttpMcpHandler } from "./http-mcp-handler.js";
import { MemorySessionOwnerStore, PostgresSessionOwnerStore, trackSessionOwnership, type SessionOwnerStore } from "./mcp-session-store.js";
import { createSessionRouter } from "./mcp-session-router.js";

interface Replica {
  name: string;
  url: string;
  store: BrowserSessionStore;
  http: Server;
  forwards: number[];
  quotas: TenantQuotas;
}

const SECRET = "replica-secret-for-tests";

async function startReplica(name: string, owners: SessionOwnerStore, tenant: string, quotas = new TenantQuotas()): Promise<Replica> {
  let evals = 0;
  const store = new BrowserSessionStore({
    open: async () => ({
      drivable: { close: async () => undefined },
      // The page reports which replica holds it, so a test can see where a call ran.
      driver: { currentUrl: () => `about:${name}`, evaluate: async () => `${name}:${++evals}` },
    }) as never,
    maxSessions: 8,
  });
  const deps = {
    version: "test",
    get tenantId() { return currentTenant() ?? "local"; },
    registry: {} as never,
    fetchHtml: async () => "",
  };
  const handler = createStatelessHttpMcpHandler(
    createHttpRequestServerFactory(deps, store),
    () => new StreamableHTTPServerTransport({ sessionIdGenerator: undefined }),
  );
  const replica = { name, url: "", store, forwards: [] as number[], quotas } as Replica;
  const tenantOf = () => currentTenant() ?? "local";
  let pipeline: ReturnType<typeof createMcpQuotaGate> | undefined;
  replica.http = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) as unknown : undefined;
      // Stands in for withAuth: every request authenticates as `tenant`.
      void runWithTenant(tenant, () => pipeline!(req, res, body));
    });
  });
  await new Promise<void>((resolve) => replica.http.listen(0, "127.0.0.1", resolve));
  const address = replica.http.address();
  if (!address || typeof address === "string") throw new Error("no port");
  replica.url = `http://127.0.0.1:${address.port}`;
  trackSessionOwnership(store, owners, replica.url);
  pipeline = createMcpQuotaGate(quotas, { tenantOf, replicaSecret: SECRET }, createSessionRouter({
    owners,
    self: replica.url,
    isLocal: (t, id) => store.get(id, t) !== null,
    tenantOf,
    secret: SECRET,
    onForward: (_owner, ms) => replica.forwards.push(ms),
  }, handler));
  return replica;
}

async function stopReplica(r: Replica): Promise<void> {
  r.http.closeAllConnections();
  await new Promise<void>((resolve) => r.http.close(() => resolve()));
  await r.store.closeAll();
}

let nextId = 1;
async function rpc(url: string, method: string, params: Record<string, unknown>): Promise<{ status: number; result?: unknown; error?: unknown; headers: Headers }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  const raw = await response.text();
  const line = raw.split("\n").find((part) => part.startsWith("data: "));
  const parsed = raw ? JSON.parse(line?.slice(6) ?? raw) as { result?: unknown; error?: unknown } : {};
  return { status: response.status, ...parsed, headers: response.headers };
}

const call = async (url: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await rpc(url, "tools/call", { name, arguments: args });
  return { ...r, text: (r.result as { content?: Array<{ text: string }> } | undefined)?.content?.[0]?.text ?? "" };
};

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}

async function timeCalls(n: number, fn: () => Promise<unknown>): Promise<{ p50: number; p95: number }> {
  const samples: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    await fn();
    samples.push(performance.now() - t);
  }
  return { p50: percentile(samples, 0.5), p95: percentile(samples, 0.95) };
}

/** The whole cross-replica flow; returns latency figures. */
async function crossReplicaFlow(a: Replica, b: Replica, samples: number) {
  // Protocol state: initialize on A, keep going on B with no session header.
  const init = await rpc(a.url, "initialize", {
    protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "replica-test", version: "1" },
  });
  expect(init.status).toBe(200);
  expect(init.headers.get("mcp-session-id")).toBeNull();
  const listed = await rpc(b.url, "tools/list", {});
  expect(listed.status).toBe(200);
  expect(JSON.stringify(listed.result)).toContain("hypercrawl_browser_open");

  // Browser session opened on A...
  const opened = await call(a.url, "hypercrawl_browser_open", {});
  const sessionId = JSON.parse(opened.text).sessionId as string;
  expect(sessionId).toBeTruthy();
  // ...continues on B: B forwards to A, so A's page answers.
  const viaB = await call(b.url, "hypercrawl_browser_evaluate", { sessionId, script: "1" });
  expect(viaB.status).toBe(200);
  expect(viaB.text).toMatch(/^"?A:\d+"?$/);
  expect(b.forwards.length).toBe(1);
  expect(b.store.list("tenant-a")).toHaveLength(0);

  // Latency: direct on the owner (local fast path) vs landing on the other replica.
  const direct = await timeCalls(samples, () => call(a.url, "hypercrawl_browser_evaluate", { sessionId, script: "1" }));
  const forwarded = await timeCalls(samples, () => call(b.url, "hypercrawl_browser_evaluate", { sessionId, script: "1" }));

  // Close from B: the owner closes it and ownership is released.
  const closed = await call(b.url, "hypercrawl_browser_close", { sessionId });
  expect(closed.status).toBe(200);
  expect(a.store.list("tenant-a")).toHaveLength(0);
  const after = await call(b.url, "hypercrawl_browser_evaluate", { sessionId, script: "1" });
  expect(after.text.toLowerCase()).toContain("session");
  return { direct, forwarded, addedP50: forwarded.p50 - direct.p50, addedP95: forwarded.p95 - direct.p95 };
}

describe("MCP HTTP sessions across two server instances (memory owner store)", () => {
  let a: Replica, b: Replica;
  beforeAll(async () => {
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("HYPERCRAWL_EVALUATE", "1");
    const owners = new MemorySessionOwnerStore();
    a = await startReplica("A", owners, "tenant-a");
    b = await startReplica("B", owners, "tenant-a");
  });
  afterAll(async () => {
    await stopReplica(a); await stopReplica(b);
    vi.unstubAllEnvs();
  });

  it("continues a session initialized on A when requests land on B, and reports routing latency", async () => {
    const m = await crossReplicaFlow(a, b, 100);
    console.log(`[session-routing memory] direct p50=${m.direct.p50.toFixed(2)}ms p95=${m.direct.p95.toFixed(2)}ms | ` +
      `forwarded p50=${m.forwarded.p50.toFixed(2)}ms p95=${m.forwarded.p95.toFixed(2)}ms | added p50=${m.addedP50.toFixed(2)}ms p95=${m.addedP95.toFixed(2)}ms`);
    // One extra loopback hop: generous bound so a busy CI box does not flake.
    expect(m.addedP50).toBeLessThan(50);
  });

  it("does not forward a session id that belongs to another tenant", async () => {
    const opened = await call(a.url, "hypercrawl_browser_open", {});
    const sessionId = JSON.parse(opened.text).sessionId as string;
    const owners = new MemorySessionOwnerStore();
    await owners.claim("tenant-a", sessionId, a.url, 60_000);
    expect(await owners.lookup("tenant-b", sessionId)).toBeNull();
    await call(a.url, "hypercrawl_browser_close", { sessionId });
  });

  it("a forwarded request with the replica secret is counted once against the request quota", async () => {
    const owners = new MemorySessionOwnerStore();
    // Shared bucket across both instances (as Postgres would provide), 3 requests per minute.
    const quotas = new TenantQuotas({ defaults: { requestsPerMinute: 3, burst: 3, maxBrowserContexts: 0, usdPerDay: 0 } });
    const qa = await startReplica("A", owners, "tenant-q", quotas);
    const qb = await startReplica("B", owners, "tenant-q", quotas);
    try {
      const opened = await call(qa.url, "hypercrawl_browser_open", {});                       // token 1
      const sessionId = JSON.parse(opened.text).sessionId as string;
      expect((await call(qb.url, "hypercrawl_browser_evaluate", { sessionId, script: "1" })).status).toBe(200); // token 2 (B only)
      expect((await call(qb.url, "hypercrawl_browser_evaluate", { sessionId, script: "1" })).status).toBe(200); // token 3
      const refused = await call(qb.url, "hypercrawl_browser_evaluate", { sessionId, script: "1" });
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(refused.error)).toContain("quota_exceeded");
    } finally {
      await stopReplica(qa); await stopReplica(qb);
    }
  });
});

const RUN_PG = hasContainerRuntime();

describe.skipIf(!RUN_PG)("MCP HTTP sessions across two server instances (Postgres owner store)", () => {
  let env: RegistryTestEnv | undefined;
  let a: Replica, b: Replica;
  beforeAll(async () => {
    env = await startRegistryTestDb(["tenant-a"]);
    vi.stubEnv("HYPERCRAWL_EVALUATE", "1");
    const owners = new PostgresSessionOwnerStore();
    // Each replica would have its own pool in production; the lookup path is identical.
    vi.stubEnv("DATABASE_URL", "");
    a = await startReplica("A", owners, "tenant-a");
    b = await startReplica("B", owners, "tenant-a");
  }, 240_000);
  afterAll(async () => {
    if (a) await stopReplica(a);
    if (b) await stopReplica(b);
    vi.unstubAllEnvs();
    await stopRegistryTestDb(env);
  });

  it("continues the session on B through hypercrawl.mcp_session_owners, and reports routing latency", async () => {
    const m = await crossReplicaFlow(a, b, 60);
    console.log(`[session-routing postgres] direct p50=${m.direct.p50.toFixed(2)}ms p95=${m.direct.p95.toFixed(2)}ms | ` +
      `forwarded p50=${m.forwarded.p50.toFixed(2)}ms p95=${m.forwarded.p95.toFixed(2)}ms | added p50=${m.addedP50.toFixed(2)}ms p95=${m.addedP95.toFixed(2)}ms`);
    expect(m.addedP50).toBeLessThan(100);
    const rows = await env!.admin.query("SELECT count(*)::int AS n FROM hypercrawl.mcp_session_owners");
    expect(rows.rows[0].n).toBe(0);
  });
});
