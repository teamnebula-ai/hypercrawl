/**
 * hypercrawl_read and hypercrawl_data log one router request row per call
 * (Phase 7 P7.5); act and the other verbs do not.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemoryRouteLogStore, flushRouteLog, setRouteLog } from "@hypercrawl/router";
import { createServer, type ServerDeps } from "./index.js";
import { BrowserSessionStore } from "./browser-sessions.js";

const FIXTURE = "<html><head><title>F</title></head><body><main><h1>Fixture</h1><p>" + "Readable public text. ".repeat(30) + "</p></main></body></html>";
vi.mock("./public-fetch.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./public-fetch.js")>();
  return { ...real, fetchPublicText: async (raw: string, o?: { signal?: AbortSignal }) => (new URL(raw).hostname === "public.test" ? FIXTURE : real.fetchPublicText(raw, o)) };
});

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
  setRouteLog(undefined);
});

async function connect() {
  const deps = {
    version: "test", tenantId: "t", toolsets: "",
    fetchHtml: async () => "<html><body><h1>Hi</h1></body></html>",
    registry: { listAll: async () => [], findByDomain: async () => [] } as never,
    browserSessions: new BrowserSessionStore({ open: async () => { throw new Error("no browser in tests"); }, maxSessions: 1 }),
  } as unknown as ServerDeps;
  const server = createServer(deps);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "route-log-test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  closers.push(() => Promise.all([client.close(), server.close()]));
  return client;
}

describe("verb request log", () => {
  it("hypercrawl_read logs a success row keyed by host, path template and intent", async () => {
    const store = new MemoryRouteLogStore();
    setRouteLog(store);
    const client = await connect();
    const r = await client.callTool({ name: "hypercrawl_read", arguments: { url: "https://public.test/posts/123", public: true } });
    expect(r.isError ?? false).toBe(false);
    await flushRouteLog();
    const rows = store.all("t");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      candidateId: "read:public", outcome: "success",
      features: { host: "public.test", pathTemplate: "/posts/:id", intent: "read", authState: "anonymous" },
    });
    expect(rows[0]!.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("hypercrawl_read logs a refused call as a fail", async () => {
    const store = new MemoryRouteLogStore();
    setRouteLog(store);
    const client = await connect();
    const r = await client.callTool({ name: "hypercrawl_read", arguments: { url: "https://127.0.0.1/", public: true } });
    expect(r.isError).toBe(true);
    await flushRouteLog();
    expect(store.all("t")).toMatchObject([{ candidateId: "read:public", outcome: "fail", features: { host: "127.0.0.1", intent: "read" } }]);
  });

  it("hypercrawl_data logs with the data action as the candidate; act is not logged", async () => {
    const store = new MemoryRouteLogStore();
    setRouteLog(store);
    const client = await connect();
    await client.callTool({ name: "hypercrawl_data", arguments: { action: "generate", url: "https://127.0.0.1/x", public: true } });
    await client.callTool({ name: "hypercrawl_act", arguments: { action: "screenshot", sessionId: "gone" } });
    await flushRouteLog();
    expect(store.all("t").map((r) => [r.candidateId, r.features.intent])).toEqual([["data:generate:public", "data"]]);
  });
});
