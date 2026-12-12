import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("./public-fetch.js", async original => ({
  ...await original<typeof import("./public-fetch.js")>(),
  fetchPublicText: vi.fn(async () => { throw new Error("offline fixture: no public transport"); }),
}));
import { __resetDataPathObservations } from "@hypercrawl/core";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildHealthReporter, buildRestFacadeDeps } from "./rest-wiring.js";
import { registerSiteTools } from "./site-tools.js";
import { searxngUpstreamHealth } from "./searxng-health.js";
import { recoverSerpTopic } from "./topic-recovery.js";
import { SearchMeasurement } from "./search-measurement.js";
import type { ServerDeps } from "./index.js";

const node = "https://sx.test/prefix";
const answer = JSON.stringify({ results: [{ url: "https://example.com/banana", title: "Banana", content: "Banana reference" }] });
const fallback = JSON.stringify({ organic: [{ link: "https://example.com/banana", title: "Banana", snippet: "Banana reference" }] });
const deps = (): ServerDeps => ({ fetchHtml: vi.fn(async () => ""),
  registry: { recordRequest: async () => undefined }, tenantId: "fixture" } as unknown as ServerDeps);

async function mcp(httpFetch?: (url: string) => Promise<string>) {
  const server = new McpServer({ name: "offline-health", version: "0" });
  registerSiteTools(server, { ...deps(), httpFetch });
  const client = new Client({ name: "offline-client", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

async function search(caller: string, fetcher: (url: string, init?: RequestInit) => Promise<string>, query = "banana") {
  if (caller === "REST") {
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => new Response(await fetcher(url, init))));
    return buildRestFacadeDeps(deps(), {}).search(query, { cache: false });
  }
  const session = await mcp(fetcher);
  try {
    const result = await session.client.callTool({ name: "hypercrawl_search", arguments: { query, scrape: false, maxAttempts: 1 } });
    return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
  } finally { await session.close(); }
}

describe("SearXNG health from actual REST and native MCP attempts", () => {
  beforeEach(() => {
    __resetDataPathObservations();
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", node);
    vi.stubEnv("HYPERCRAWL_SERPER_API_KEY", "synthetic-not-a-credential");
    vi.stubEnv("HYPERCRAWL_PROXIES", "");
    vi.stubEnv("HYPERCRAWL_PROXY", "");
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it.each(["REST", "MCP"])("records %s success only after a real configured-node response", async caller => {
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => answer);
    await search(caller, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]![1]).toMatchObject({ redirect: "error" });
    expect(searxngUpstreamHealth(node).status).toBe("ok");
    expect(searxngUpstreamHealth(node).detail).toBe("1 recent configured SearXNG request(s) succeeded");
    expect(searxngUpstreamHealth("https://other.test").status).toBe("unknown");
  });

  it.each(["REST", "MCP"])("keeps %s transport failure down when Serper fallback succeeds", async caller => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.startsWith(node)) throw new Error("private-key query=private");
      expect(searxngUpstreamHealth(node).status).toBe("down");
      return fallback;
    });
    expect(await search(caller, fetcher)).toMatchObject({ provider: "serper" });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(searxngUpstreamHealth(node).status).toBe("down");
    expect(JSON.stringify(searxngUpstreamHealth(node))).not.toContain("private");
  });

  it.each(["REST", "MCP"])("rejects %s malformed result rows and retains the failure before fallback", async caller => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.startsWith(node)) return '{"results":[null]}';
      expect(searxngUpstreamHealth(node).status).toBe("down");
      return fallback;
    });
    expect(await search(caller, fetcher)).toMatchObject({ provider: "serper" });
    expect(searxngUpstreamHealth(node)).toMatchObject({ status: "down", detail: expect.stringContaining("invalid JSON") });
  });

  it.each(["REST", "MCP"])("keeps %s HTTP failure down even when the error body contains usable rows", async caller => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(url.startsWith(node) ? answer : fallback,
      { status: url.startsWith(node) ? 503 : 200 })));
    if (caller === "REST") {
      expect(await buildRestFacadeDeps(deps(), {}).search("banana", { cache: false })).toMatchObject({ provider: "serper" });
    } else {
      const session = await mcp();
      try {
        const result = await session.client.callTool({ name: "hypercrawl_search", arguments: { query: "banana", scrape: false } });
        expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ provider: "serper" });
      } finally { await session.close(); }
    }
    expect(searxngUpstreamHealth(node).status).toBe("down");
  });

  it.each(["REST", "MCP"])("records %s topic recovery only after its relevance verdict", async caller => {
    const query = "Internet Assigned Numbers Authority example domains";
    const main = JSON.stringify({ results: [
      { title: "Root Zone Database - Internet Assigned Numbers Authority", url: "https://www.iana.org/domains/root/db" },
      { title: "IANA-managed Reserved Domains", url: "https://www.iana.org/domains/reserved", content: "Example domains maintained for documentation." },
    ] });
    for (const recovery of ["off-topic", "malformed", "transport", "accepted"]) {
      __resetDataPathObservations();
      let calls = 0;
      const fetcher = vi.fn(async () => {
        if (calls++ === 0) return main;
        if (recovery === "transport") throw new Error("private upstream detail");
        return recovery === "malformed" ? '{"results":[null]}' : JSON.stringify({ results: [
          recovery === "accepted" ? { title: "Example Domains", url: "https://www.iana.org/help/example-domains" }
            : { title: "Unrelated Banana", url: "https://example.com/banana" },
        ] });
      });
      expect(await search(caller, fetcher, query)).toMatchObject({ provider: "searxng" });
      expect(fetcher).toHaveBeenCalledTimes(2);
      const nodeHealthy = recovery === "accepted" || recovery === "off-topic";
      expect(searxngUpstreamHealth(node).status).toBe(nodeHealthy ? "ok" : "degraded");
      expect(searxngUpstreamHealth(node).detail).toContain(nodeHealthy ? "2 recent" : "1/2 recent");
      expect(JSON.stringify(searxngUpstreamHealth(node))).not.toContain("private");
    }
  });

  it("records no recovery observation when no lookup is admitted", async () => {
    const fetcher = vi.fn();
    const observe = vi.fn();
    for (const budget of [0, 1_000]) await recoverSerpTopic("banana", [], budget, new SearchMeasurement(), fetcher, observe);
    expect(fetcher).not.toHaveBeenCalled();
    expect(observe).not.toHaveBeenCalled();
  });

  it("does not credit a different per-call MCP override to the configured node", async () => {
    const session = await mcp(async () => answer);
    try {
      await session.client.callTool({ name: "hypercrawl_search", arguments: { query: "banana", searxngBaseUrl: "https://other.test", scrape: false } });
      expect(searxngUpstreamHealth(node).status).toBe("unknown");
      expect(searxngUpstreamHealth("https://other.test").status).toBe("unknown");
    } finally { await session.close(); }
  });

  it("does not turn REST cache reads into fresh upstream evidence", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const fetcher = vi.fn(async () => new Response(answer));
    vi.stubGlobal("fetch", fetcher);
    const rest = buildRestFacadeDeps(deps(), {});
    expect(await rest.search("banana", {})).toMatchObject({ cache: { status: "miss" } });
    clock.mockReturnValue(2_000);
    expect(await rest.search("banana", {})).toMatchObject({ cache: { status: "hit" } });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(searxngUpstreamHealth(node, 2_000).checkedAt).toBe(1_000);
    expect(searxngUpstreamHealth(node, 601_001).status).toBe("unknown");
  });

  it("records coalesced REST work once and preserves its real completion timestamp", async () => {
    let resolve!: (response: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>(r => { resolve = r; }));
    vi.stubGlobal("fetch", fetcher);
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const rest = buildRestFacadeDeps(deps(), {});
    const first = rest.search("banana", {});
    const second = rest.search("banana", {});
    await Promise.resolve();
    clock.mockReturnValue(2_000);
    resolve(new Response(answer));
    await Promise.all([first, second]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(searxngUpstreamHealth(node, 2_000)).toMatchObject({
      checkedAt: 2_000, detail: "1 recent configured SearXNG request(s) succeeded",
    });
  });

  it("polls config only and recomputes passive expiry while liveness is cached", async () => {
    let at = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => at);
    const fetcher = vi.fn(async (url: string) => new Response(url.endsWith("/config") ? '{"engines":[{"name":"serper"}]}' : answer));
    vi.stubGlobal("fetch", fetcher);
    const reporter = buildHealthReporter({ ttlMs: 1_000_000, now: () => at, env: { HYPERCRAWL_SEARXNG_URL: node } });
    const empty = await reporter();
    expect(empty.checks.searxng_node!.status).toBe("ok");
    expect(empty.checks.searxng!.status).toBe("unknown");
    expect(fetcher.mock.calls.map(call => call[0])).toEqual([`${node}/config`]);
    await buildRestFacadeDeps(deps(), {}).search("banana", { cache: false });
    expect((await reporter()).checks.searxng).toMatchObject({ status: "ok", checkedAt: 1_000 });
    at = 601_001;
    expect((await reporter()).checks.searxng!.status).toBe("unknown");
    expect(fetcher.mock.calls.map(call => call[0]).filter(url => url.endsWith("/config"))).toHaveLength(1);
  });

  it("does not reuse cached liveness when the configured node changes", async () => {
    const env = { HYPERCRAWL_SEARXNG_URL: node };
    const fetcher = vi.fn(async (_url: string) => new Response('{"engines":[{"name":"serper"}]}'));
    vi.stubGlobal("fetch", fetcher);
    const reporter = buildHealthReporter({ env, ttlMs: 60_000 });
    await reporter();
    env.HYPERCRAWL_SEARXNG_URL = "https://other.test";
    expect((await reporter()).checks.searxng!.status).toBe("unknown");
    expect(fetcher.mock.calls.map(call => call[0])).toEqual([`${node}/config`, "https://other.test/config"]);
  });

  it("treats an empty engine config as liveness only, with no upstream evidence", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"engines":[]}')));
    const report = await buildHealthReporter({ env: { HYPERCRAWL_SEARXNG_URL: node } })();
    expect(report.checks.searxng_node!.status).toBe("ok");
    expect(report.checks.searxng!.status).toBe("unknown");
    expect(report.status).toBe("unknown");
  });

  it("discards in-flight liveness evidence when configuration changes before completion", async () => {
    const env = { HYPERCRAWL_SEARXNG_URL: node };
    let resolve!: (response: Response) => void;
    const fetcher = vi.fn(async (_url: string) => new Response('{"engines":[]}'));
    fetcher.mockImplementationOnce(() => new Promise<Response>(r => { resolve = r; }));
    vi.stubGlobal("fetch", fetcher);
    const reporter = buildHealthReporter({ env, ttlMs: 60_000 });
    const pending = reporter();
    env.HYPERCRAWL_SEARXNG_URL = "https://other.test";
    resolve(new Response('{"engines":[]}'));
    expect((await pending).checks.searxng_node).toMatchObject({ status: "unknown", detail: expect.stringContaining("changed") });
    await reporter();
    expect(fetcher.mock.calls.map(call => call[0])).toEqual([`${node}/config`, "https://other.test/config"]);
  });
});
