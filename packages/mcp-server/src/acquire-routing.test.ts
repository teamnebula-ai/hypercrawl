import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { BrowserSessionStore } from "./browser-sessions.js";
import { createHttpRequestServerFactory, type ServerDeps } from "./index.js";
import { currentTenant, runWithTenant } from "./tenant-context.js";

// Stand in for the ladder so the test can run the specialist rung it was handed.
const ladder = vi.hoisted(() => ({ runDataAcquire: vi.fn() }));
vi.mock("./acquire-tool.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./acquire-tool.js")>()),
  runDataAcquire: ladder.runDataAcquire,
}));

const PAGE = `<article><a href="/ada/status/2117681681658437728">Nov 3</a><div dir="auto">words</div></article>`;

describe("hypercrawl_acquire on an X page", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("asks the read router instead of going straight to the signed-in capture", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const routeRead = vi.fn(async () => "direct" as const);
    let specialist: unknown;
    ladder.runDataAcquire.mockImplementation(async (url: string, _o: unknown, rungs: { runSpecialist: (u: string) => Promise<unknown> }) => {
      specialist = await rungs.runSpecialist(url);
      return { tier: 6, via: "specialist", data: {}, costUsd: 0, slotSeconds: 0, blocked: false, attempts: [] };
    });
    const deps: ServerDeps = {
      version: "test",
      get tenantId() { return currentTenant() ?? "local"; },
      registry: { findApiTemplate: async () => null, findByDomain: async () => [] } as never,
      fetchHtml: async () => "<html></html>",
      emitAcquireMetric: () => {},
      readRouting: { routeRead, onRead: () => {}, directRenderHtml: async () => PAGE },
    };
    const store = new BrowserSessionStore({ open: async () => { throw new Error("no browser in this test"); } });
    const server = runWithTenant("t1", createHttpRequestServerFactory(deps, store));
    const client = new Client({ name: "t", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    await client.callTool({ name: "hypercrawl_acquire", arguments: { url: "https://x.com/ada" } });
    await client.close();
    await server.close();
    await store.dispose();
    expect(routeRead).toHaveBeenCalledOnce();
    expect(specialist).toMatchObject({ engine: "direct" });
  });
});
