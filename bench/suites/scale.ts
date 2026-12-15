/**
 * Suite — scale (Phase 3 Q1). Offline, in-process.
 *
 * - quota correctness: 200 concurrent admissions against a 20-token bucket admit
 *   exactly 20; 20 concurrent session opens against a 3-context limit open 3.
 * - replica contexts (R5): two replicas on one quota store, 20 concurrent opens of
 *   every browser kind against a limit of 3 open 3; a crashed replica's slots
 *   free after the lease.
 * - quota overhead: p50/p95 of one memory-backed admission.
 * - session routing: two HTTP MCP server instances share a session-owner store;
 *   a browser session opened on A is driven through B (forwarded). Reports the
 *   added per-request latency vs calling A directly. Loopback only, so this is
 *   the routing cost itself, not network distance.
 */
import { createServer as createHttpServer, type Server } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { BrowserSessionStore } from "../../packages/mcp-server/src/browser-sessions.js";
import { createHttpRequestServerFactory } from "../../packages/mcp-server/src/index.js";
import { TenantQuotas, limitBrowserSessions } from "../../packages/mcp-server/src/quota.js";
import { runWithTenant } from "../../packages/mcp-server/src/tenant-context.js";
import { createStatelessHttpMcpHandler } from "../../packages/cli/src/http-mcp-handler.js";
import { MemorySessionOwnerStore, trackSessionOwnership } from "../../packages/cli/src/mcp-session-store.js";
import { createSessionRouter } from "../../packages/cli/src/mcp-session-router.js";
import { replicaContextQuota } from "../adapters.js";
import type { SuiteResult } from "../lib/types.js";
import { percentile, round } from "../lib/util.js";

const SAMPLES = Number(process.env.BENCH_SCALE_SAMPLES ?? 150);
const TENANT = "bench";

const limits = { requestsPerMinute: 0, burst: 0, maxBrowserContexts: 0, usdPerDay: 0 };

function fakeStore(name: string): BrowserSessionStore {
  return new BrowserSessionStore({
    open: async () => ({
      drivable: { close: async () => undefined },
      driver: { currentUrl: () => `about:${name}`, evaluate: async () => name },
    }) as never,
    maxSessions: 64,
  });
}

async function replica(name: string, owners: MemorySessionOwnerStore): Promise<{ url: string; http: Server; store: BrowserSessionStore }> {
  const store = fakeStore(name);
  const deps = { version: "bench", get tenantId() { return TENANT; }, registry: {} as never, fetchHtml: async () => "" };
  const handler = createStatelessHttpMcpHandler(
    createHttpRequestServerFactory(deps, store),
    () => new StreamableHTTPServerTransport({ sessionIdGenerator: undefined }),
  );
  let routed: ReturnType<typeof createSessionRouter> | undefined;
  const http = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      void runWithTenant(TENANT, () => routed!(req, res, body));
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const url = `http://127.0.0.1:${address.port}`;
  trackSessionOwnership(store, owners, url);
  routed = createSessionRouter({ owners, self: url, isLocal: (t, id) => store.get(id, t) !== null, tenantOf: () => TENANT }, handler);
  return { url, http, store };
}

let rpcId = 1;
async function callTool(url: string, name: string, args: Record<string, unknown>): Promise<string> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } }),
  });
  const raw = await response.text();
  const line = raw.split("\n").find((l) => l.startsWith("data: "));
  const parsed = JSON.parse(line?.slice(6) ?? raw) as { result?: { content?: Array<{ text: string }> } };
  return parsed.result?.content?.[0]?.text ?? "";
}

async function timed(n: number, fn: () => Promise<unknown>): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    await fn();
    out.push(performance.now() - t);
  }
  return out.sort((a, b) => a - b);
}

export async function runScale(): Promise<SuiteResult> {
  const t0 = performance.now();
  // Legacy browser tool names and evaluate are not on the default surface.
  const prev = { HYPERCRAWL_EVALUATE: process.env.HYPERCRAWL_EVALUATE, HYPERCRAWL_TOOLSETS: process.env.HYPERCRAWL_TOOLSETS };
  process.env.HYPERCRAWL_EVALUATE = "1";
  process.env.HYPERCRAWL_TOOLSETS = "all";
  const metrics: Record<string, number> = { samples: SAMPLES };
  const cases: SuiteResult["cases"] = [];
  try {
    // Quota correctness under concurrency.
    const bucket = new TenantQuotas({ now: () => 0, defaults: { ...limits, requestsPerMinute: 20 } });
    const admitted = (await Promise.all(Array.from({ length: 200 }, () => bucket.admitRequest(TENANT)))).filter((r) => r === null).length;
    const ctxQuotas = new TenantQuotas({ defaults: { ...limits, maxBrowserContexts: 3 } });
    const ctxStore = limitBrowserSessions(fakeStore("ctx"), ctxQuotas);
    const opened = (await Promise.allSettled(Array.from({ length: 20 }, () => ctxStore.open({}, TENANT)))).filter((r) => r.status === "fulfilled").length;
    await ctxStore.closeAll();
    metrics.quotaCorrect = admitted === 20 && opened === 3 ? 1 : 0;
    cases.push({ id: "quota-concurrency", admitted, expectedAdmitted: 20, opened, expectedOpened: 3 });

    // Browser contexts shared across replicas, every kind, crash reclaimed (R5).
    const rc = await replicaContextQuota();
    metrics.replicaContextsCorrect = rc.opened === rc.limit && rc.reclaimedAfterCrash ? 1 : 0;
    cases.push({ id: "replica-contexts", ...rc });

    // Quota overhead per admission (memory backend, limit on).
    const overhead = new TenantQuotas({ defaults: { ...limits, requestsPerMinute: 1e9 } });
    const admitSamples = await timed(SAMPLES * 10, () => overhead.admitRequest(TENANT));
    metrics["quotaAdmit.p50Ms"] = round(percentile(admitSamples, 50), 4);
    metrics["quotaAdmit.p95Ms"] = round(percentile(admitSamples, 95), 4);

    // Session routing across two instances.
    const owners = new MemorySessionOwnerStore();
    const a = await replica("A", owners);
    const b = await replica("B", owners);
    try {
      const sessionId = JSON.parse(await callTool(a.url, "hypercrawl_browser_open", {})).sessionId as string;
      const continued = (await callTool(b.url, "hypercrawl_browser_evaluate", { sessionId, script: "1" })).includes("A");
      metrics.sessionContinues = continued ? 1 : 0;
      for (let i = 0; i < 10; i++) {          // warm-up
        await callTool(a.url, "hypercrawl_browser_evaluate", { sessionId, script: "1" });
        await callTool(b.url, "hypercrawl_browser_evaluate", { sessionId, script: "1" });
      }
      const direct = await timed(SAMPLES, () => callTool(a.url, "hypercrawl_browser_evaluate", { sessionId, script: "1" }));
      const forwarded = await timed(SAMPLES, () => callTool(b.url, "hypercrawl_browser_evaluate", { sessionId, script: "1" }));
      metrics["direct.p50Ms"] = round(percentile(direct, 50), 3);
      metrics["direct.p95Ms"] = round(percentile(direct, 95), 3);
      metrics["forwarded.p50Ms"] = round(percentile(forwarded, 50), 3);
      metrics["forwarded.p95Ms"] = round(percentile(forwarded, 95), 3);
      metrics["routingAdded.p50Ms"] = round(Math.max(0, percentile(forwarded, 50) - percentile(direct, 50)), 3);
      metrics["routingAdded.p95Ms"] = round(Math.max(0, percentile(forwarded, 95) - percentile(direct, 95)), 3);
      await callTool(b.url, "hypercrawl_browser_close", { sessionId });
    } finally {
      for (const r of [a, b]) {
        r.http.closeAllConnections();
        await new Promise<void>((resolve) => r.http.close(() => resolve()));
        await r.store.closeAll();
      }
    }
  } finally {
    for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  return { name: "scale", metrics, cases, durationMs: Math.round(performance.now() - t0) };
}
