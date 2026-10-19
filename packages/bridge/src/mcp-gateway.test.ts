import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { request as httpRequest } from "node:http";
import WebSocket from "ws";
import { startCollectorBroker } from "./collector.js";
import { createCollectorMcpGateway } from "./mcp-gateway.js";
import type { RemoteClient, ToolCatalog } from "./collector-mcp-remote.js";

const config = { extensionId: "abcdefghijklmnopabcdefghijklmnop", token: "t".repeat(48), tenant: "local" as const, port: 9867 };
const catalog: ToolCatalog = { serverInfo: { name: "hypercrawl", version: "test" }, tools:
  ["hypercrawl_linkedin_read", "hypercrawl_status", "hypercrawl_browser_open", "hypercrawl_browser_list"].map(name => ({ name, inputSchema: { type: "object" as const } })) };
const closes: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });
async function fixture(opts: Parameters<typeof createCollectorMcpGateway>[3] = {}) {
  const clients: Array<{ close: ReturnType<typeof vi.fn>; callTool: ReturnType<typeof vi.fn>; transport: unknown; onclose?: () => void }> = [];
  const createRemote = vi.fn(async () => {
    const n = clients.length + 1;
    const remote = { close: vi.fn(async () => {}), transport: {}, ping: vi.fn(async () => ({})),
      callTool: vi.fn(async () => ({ content: [{ type: "text", text: JSON.stringify({ sessionId: `peer-${n}` }) }] })) };
    clients.push(remote); return remote as unknown as RemoteClient;
  });
  const broker = await startCollectorBroker(config, { port: 0, mcp: read => createCollectorMcpGateway(catalog, read, createRemote, opts) });
  closes.push(() => broker.stop());
  const connect = async (headers = {}) => {
    const client = new Client({ name: "gateway-test", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${broker.port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${config.token}`, ...headers } } });
    closes.push(async () => { await transport.terminateSession().catch(() => {}); await client.close(); });
    await client.connect(transport);
    return { client, transport };
  };
  return { broker, createRemote, clients, connect };
}
async function extension(broker: { port: number }) {
  const ws = new WebSocket(`ws://127.0.0.1:${broker.port}/`, { origin: `chrome-extension://${config.extensionId}` });
  await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  return ws;
}
const page = (url: string) => ({ url, title: "Feed", html: "<main>Safe content</main>", text: "Safe content", authenticated: true, source: "chrome-profile" });

describe("Collector MCP sessions", () => {
  it("initializes more than two real peers without VM engines", async () => {
    const f = await fixture(); const peers = await Promise.all([f.connect(), f.connect(), f.connect(), f.connect()]);
    expect(new Set(peers.map(p => p.transport.sessionId)).size).toBe(4);
    for (const { client } of peers) { expect((await client.listTools()).tools).toHaveLength(4); await client.ping(); }
    expect(f.createRemote).not.toHaveBeenCalled();
  });
  it("retains bearer, Host and no-Origin gates on all MCP methods", async () => {
    const f = await fixture();
    await expect(f.connect({ Authorization: "Bearer invalid" })).rejects.toThrow();
    await expect(f.connect({ Origin: "https://evil.test" })).rejects.toThrow();
    for (const method of ["POST", "GET", "DELETE"]) {
      const status = await new Promise<number>((resolve, reject) => {
        const request = httpRequest({ hostname: "127.0.0.1", port: f.broker.port, path: "/mcp", method,
          headers: { authorization: `Bearer ${config.token}`, Host: "evil.test", "content-type": "application/json" } },
        res => { res.resume(); resolve(res.statusCode!); });
        request.on("error", reject); request.end(method === "POST" ? "{}" : undefined);
      });
      expect(status).toBe(401);
    }
  });
  it("owns its LinkedIn schema and expires abandoned sessions without VM work", async () => {
    let clock = 0; const f = await fixture({ now: () => clock, idleMs: 100, sweepMs: 5 });
    const { client } = await f.connect();
    const local = (await client.listTools()).tools.find(t => t.name === "hypercrawl_linkedin_read")!;
    expect(local.inputSchema.additionalProperties).toBe(false);
    expect(local.outputSchema?.properties).toHaveProperty("authenticated");
    const headers = { authorization: `Bearer ${config.token}`, "content-type": "application/json; charset=utf-8", accept: "application/json, text/event-stream" };
    const response = await fetch(`http://127.0.0.1:${f.broker.port}/mcp`, { method: "POST", headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "abandoned", version: "1" } } }) });
    expect(response.status).toBe(200); await response.text();
    const id = response.headers.get("mcp-session-id")!;
    clock = 1000; await new Promise(resolve => setTimeout(resolve, 15));
    const expired = await fetch(`http://127.0.0.1:${f.broker.port}/mcp`, { method: "POST", headers: { ...headers, "mcp-session-id": id }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) });
    expect(expired.status).toBe(404); await expired.body?.cancel();
    await client.ping(); expect(f.createRemote).not.toHaveBeenCalled();
  });
  it("validates live LinkedIn results and omits HTML/cookies with no remote engine", async () => {
    const f = await fixture(); const ws = await extension(f.broker); const visited: string[] = [];
    let result: unknown;
    ws.on("message", raw => { const req = JSON.parse(String(raw)); visited.push(req.url);
      ws.send(JSON.stringify({ id: req.id, ok: true, result: result ?? page(req.url) })); });
    const { client } = await f.connect();
    const r = await client.callTool({ name: "hypercrawl_linkedin_read", arguments: {} });
    expect(JSON.parse((r.content as Array<{ text: string }>)[0]!.text)).toEqual({ url: "https://www.linkedin.com/feed/", title: "Feed", text: "Safe content", authenticated: true, source: "chrome-profile" });
    result = { ...page("https://www.linkedin.com/feed/"), authenticated: false };
    expect((await client.callTool({ name: "hypercrawl_linkedin_read" })).isError).toBe(true);
    result = page("https://www.linkedin.com/login");
    expect((await client.callTool({ name: "hypercrawl_linkedin_read" })).isError).toBe(true);
    for (const args of [{ url: "https://linkedin.com/logout" }, { url: "https://linkedin.com/feed/?token=bad" }, { script: "document.cookie" }]) {
      expect((await client.callTool({ name: "hypercrawl_linkedin_read", arguments: args })).isError).toBe(true);
    }
    expect(visited).toHaveLength(3); expect(f.createRemote).not.toHaveBeenCalled();
  });
  it("adds people[] for a connections list and keeps HTML out of the result", async () => {
    const f = await fixture(); const ws = await extension(f.broker);
    const search = `https://www.linkedin.com/search/results/people/?connectionOf=${encodeURIComponent(JSON.stringify(["ACoAAAExampleMemberUrn0001"]))}`;
    const html = `<main><div role="list"><div role="listitem"><a href="https://www.linkedin.com/in/jane-doe/"><p><a href="https://www.linkedin.com/in/jane-doe/">Jane Doe</a><span> • 2nd</span></p><p>Founder</p><p>Portland</p></a></div></div></main>`;
    ws.on("message", raw => { const req = JSON.parse(String(raw)); ws.send(JSON.stringify({ id: req.id, ok: true, result: { ...page(req.url), html } })); });
    const { client } = await f.connect();
    const r = await client.callTool({ name: "hypercrawl_linkedin_read", arguments: { url: `${search}&origin=MEMBER_PROFILE_CANNED_SEARCH` } });
    const body = JSON.parse((r.content as Array<{ text: string }>)[0]!.text);
    expect(body.url).toBe(search);
    expect(body.people).toEqual([{ name: "Jane Doe", headline: "Founder", location: "Portland", degree: "2nd", profileUrl: "https://www.linkedin.com/in/jane-doe/" }]);
    expect(body).not.toHaveProperty("html");
    expect(f.createRemote).not.toHaveBeenCalled();
  });
  it("keeps a long-running peer and its retained engine after the call finishes", async () => {
    let clock = 0; const f = await fixture({ now: () => clock, idleMs: 100, sweepMs: 5 });
    let start!: () => void; const ready = new Promise<void>(resolve => { start = resolve; });
    let finish!: () => void; const held = new Promise<void>(resolve => { finish = resolve; });
    const original = f.createRemote.getMockImplementation()!;
    f.createRemote.mockImplementationOnce(async () => {
      const r = await original(); r.callTool = vi.fn(async () => { start(); await held; return { content: [{ type: "text", text: "open" }] }; }) as RemoteClient["callTool"]; return r;
    });
    const headers = { authorization: `Bearer ${config.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
    const endpoint = `http://127.0.0.1:${f.broker.port}/mcp`;
    const init = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "long-call", version: "1" } } }) });
    await init.text(); const sessionHeaders = { ...headers, "mcp-session-id": init.headers.get("mcp-session-id")! };
    const call = fetch(endpoint, { method: "POST", headers: sessionHeaders, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "hypercrawl_browser_open" } }) }).then(r => r.text());
    await ready; clock = 1000; await new Promise(resolve => setTimeout(resolve, 15));
    finish(); await call; await new Promise(resolve => setTimeout(resolve, 15));
    const next = await fetch(endpoint, { method: "POST", headers: sessionHeaders, body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }) });
    expect(next.status).toBe(200); await next.text(); expect(f.clients[0]!.close).not.toHaveBeenCalled();
  });
  it("keeps the local peer alive when Collector is disconnected", async () => {
    const f = await fixture(); const { client } = await f.connect();
    expect((await client.callTool({ name: "hypercrawl_linkedin_read" })).isError).toBe(true);
    expect((await client.listTools()).tools).toHaveLength(4);
    expect(f.createRemote).not.toHaveBeenCalled();
  });
  it("isolates stateful remote engines and closes only the terminating peer's engine", async () => {
    const f = await fixture(); const a = await f.connect(); const b = await f.connect();
    const opened = await Promise.all([a.client.callTool({ name: "hypercrawl_browser_open" }), b.client.callTool({ name: "hypercrawl_browser_open" })]);
    expect(opened[0].content).not.toEqual(opened[1].content); expect(f.createRemote).toHaveBeenCalledTimes(2);
    await a.transport.terminateSession();
    expect(f.clients[0]!.close).toHaveBeenCalledOnce(); expect(f.clients[1]!.close).not.toHaveBeenCalled();
    await b.client.callTool({ name: "hypercrawl_browser_list" }); expect(f.createRemote).toHaveBeenCalledTimes(2);
  });
  it("shares startup only within one peer and releases stateless status engines", async () => {
    const f = await fixture(); const { client } = await f.connect();
    const original = f.createRemote.getMockImplementation()!;
    f.createRemote.mockImplementationOnce(async () => {
      const remote = await original(); let calls = 0;
      let release!: () => void; const together = new Promise<void>(resolve => { release = resolve; });
      remote.callTool = vi.fn(async () => {
        if (++calls === 2) release(); await together;
        return { content: [{ type: "text", text: "status" }] };
      }) as RemoteClient["callTool"];
      return remote;
    });
    await Promise.all([client.callTool({ name: "hypercrawl_status" }), client.callTool({ name: "hypercrawl_status" })]);
    expect(f.clients[0]!.callTool).toHaveBeenCalledWith(expect.objectContaining({ arguments: {} }), undefined, expect.anything());
    expect(f.createRemote).toHaveBeenCalledTimes(1); expect(f.clients[0]!.close).toHaveBeenCalledOnce();
    await client.ping(); await client.listTools(); expect(f.createRemote).toHaveBeenCalledTimes(1);
    await client.callTool({ name: "hypercrawl_status" }); expect(f.createRemote).toHaveBeenCalledTimes(2);
  });
  it("propagates cancellation while ping/discovery stay responsive", async () => {
    const f = await fixture(); const { client } = await f.connect();
    await client.callTool({ name: "hypercrawl_browser_open" });
    let started!: () => void; const ready = new Promise<void>(resolve => { started = resolve; });
    let aborted!: () => void; const cancelled = new Promise<void>(resolve => { aborted = resolve; });
    f.clients[0]!.callTool.mockImplementationOnce((_p, _s, options) => new Promise((_resolve, reject) => {
      started(); options.signal.addEventListener("abort", () => { aborted(); reject(new Error("cancelled")); }, { once: true });
    }));
    const controller = new AbortController();
    const pending = client.callTool({ name: "hypercrawl_browser_list" }, undefined, { signal: controller.signal });
    const failed = expect(pending).rejects.toThrow();
    await ready; await client.ping(); expect((await client.listTools()).tools).toHaveLength(4);
    controller.abort(); await failed; await cancelled;
    expect(f.clients[0]!.close).not.toHaveBeenCalled();
  });
  it("does not execute cancelled queued LinkedIn navigation", async () => {
    const f = await fixture(); const ws = await extension(f.broker); const seen: Array<{ id: string; url: string }> = [];
    let started!: () => void; const ready = new Promise<void>(resolve => { started = resolve; });
    ws.on("message", raw => { seen.push(JSON.parse(String(raw))); started(); });
    const { client } = await f.connect();
    const first = client.callTool({ name: "hypercrawl_linkedin_read" }); await ready;
    const controller = new AbortController();
    const second = client.callTool({ name: "hypercrawl_linkedin_read", arguments: { url: "https://www.linkedin.com/in/cancelled/" } }, undefined, { signal: controller.signal });
    const rejected = expect(second).rejects.toThrow();
    await new Promise(resolve => setTimeout(resolve, 20)); controller.abort(); await rejected;
    await new Promise(resolve => setTimeout(resolve, 20));
    ws.send(JSON.stringify({ id: seen[0]!.id, ok: true, result: page(seen[0]!.url) }));
    expect((await first).isError).not.toBe(true); await new Promise(resolve => setTimeout(resolve, 20));
    expect(seen.map(r => r.url)).toEqual(["https://www.linkedin.com/feed/"]);
  });
  it("never retries failed actions, and preserves a healthy remote session", async () => {
    const f = await fixture(); const { client } = await f.connect(); await client.callTool({ name: "hypercrawl_browser_open" });
    f.clients[0]!.callTool.mockRejectedValueOnce(new Error("secret must not escape"));
    const failed = await client.callTool({ name: "hypercrawl_browser_list" });
    expect(failed.isError).toBe(true); expect(JSON.stringify(failed)).not.toContain("secret must not escape");
    expect(f.createRemote).toHaveBeenCalledTimes(1); expect(f.clients[0]!.close).not.toHaveBeenCalled();
    await client.callTool({ name: "hypercrawl_browser_list" }); expect(f.createRemote).toHaveBeenCalledTimes(1);
  });
});
