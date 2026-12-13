import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { PageDriver } from "@hypercrawl/agent";
import { setEgressResolver } from "@hypercrawl/core";
import { egressRefusal, egressUrl } from "./egress-url.js";
import { registerBrowserTools } from "./browser-tools.js";
import { BrowserSessionStore } from "./browser-sessions.js";

afterEach(() => { setEgressResolver(null); vi.unstubAllEnvs(); });

describe("egressUrl schema", () => {
  it("refuses private, metadata and non-http URLs and accepts public ones", async () => {
    setEgressResolver(async (host) => host === "rebind.example" ? [{ address: "10.0.0.7", family: 4 }] : [{ address: "93.184.216.34", family: 4 }]);
    const schema = egressUrl();
    for (const bad of ["http://169.254.169.254/", "file:///etc/passwd", "http://localhost:3000/", "http://[::1]/", "https://rebind.example/"]) {
      const r = await schema.safeParseAsync(bad);
      expect(r.success, bad).toBe(false);
    }
    expect((await schema.safeParseAsync("https://public.example/")).success).toBe(true);
  });

  it("lets an unresolvable name through (nothing to dial; the browser guard re-checks)", async () => {
    setEgressResolver(async () => { throw new Error("ENOTFOUND"); });
    expect(await egressRefusal("https://nx.example/")).toBeNull();
  });

  it("honours HYPERCRAWL_ALLOW_PRIVATE_NETWORK=1", async () => {
    vi.stubEnv("HYPERCRAWL_ALLOW_PRIVATE_NETWORK", "1");
    expect(await egressRefusal("http://127.0.0.1:8080/")).toBeNull();
    expect(await egressRefusal("file:///etc/passwd")).toMatch(/scheme/);
  });
});

describe("browser tools refuse private destinations through the MCP schema", () => {
  async function connect() {
    const navigate = vi.fn(async () => ({ ok: true, detail: "navigated" }));
    const openTab = vi.fn(async () => ({ ok: true, detail: "opened" }));
    const download = vi.fn(async () => ({ ok: true, detail: "downloaded" }));
    const stub = () => vi.fn(async () => ({ ok: true, detail: "ok" }));
    const driver = {
      currentUrl: () => "https://example.com/", navigate, openTab, download,
      click: stub(), type: stub(), evaluate: stub(), upload: stub(), scroll: stub(), key: stub(),
      switchTab: stub(), select: stub(), closeTab: stub(), solveCaptcha: stub(),
      listTabs: vi.fn(async () => []), readPage: vi.fn(async () => ({})), screenshot: vi.fn(async () => ""),
    } as unknown as PageDriver;
    const opened = vi.fn(async () => ({ drivable: { page: {} as never, close: async () => {} }, driver }));
    const store = new BrowserSessionStore({ open: opened });
    const server = new McpServer({ name: "egress-test", version: "test" });
    registerBrowserTools(server, store);
    const client = new Client({ name: "egress-client", version: "test" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st); await client.connect(ct);
    return { client, store, navigate, openTab, download, opened };
  }
  const text = (r: unknown) => ((r as { content: Array<{ text?: string }> }).content[0]?.text ?? "");

  it.each([
    ["hypercrawl_browser_open", {}],
    ["hypercrawl_browser_navigate", { sessionId: "s" }],
    ["hypercrawl_browser_tab_open", { sessionId: "s" }],
    ["hypercrawl_browser_download", { sessionId: "s" }],
  ])("%s refuses the metadata endpoint before touching a browser", async (tool, extra) => {
    const { client, navigate, openTab, download, opened } = await connect();
    const r = await client.callTool({ name: tool, arguments: { ...extra, url: "http://169.254.169.254/latest/meta-data/" } });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/egress denied/);
    for (const fn of [navigate, openTab, download, opened]) expect(fn).not.toHaveBeenCalled();
  });

  it("still navigates a public URL", async () => {
    setEgressResolver(async () => [{ address: "93.184.216.34", family: 4 }]);
    const { client, store, navigate } = await connect();
    const id = await store.open({});
    const r = await client.callTool({ name: "hypercrawl_browser_navigate", arguments: { sessionId: id, url: "https://public.example/" } });
    expect(r.isError).toBeFalsy();
    expect(navigate).toHaveBeenCalled();
    // The refinement does not disturb the advertised JSON Schema.
    const { tools } = await client.listTools();
    const nav = tools.find((t) => t.name === "hypercrawl_browser_navigate")!;
    expect((nav.inputSchema.properties as Record<string, { type?: string }>).url?.type).toBe("string");
  });
});
