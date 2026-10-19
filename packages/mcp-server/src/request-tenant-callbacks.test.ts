import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { BrowserSessionStore } from "./browser-sessions.js";
import { createHttpRequestServerFactory, type ServerDeps } from "./index.js";
import { currentTenant, runWithTenant } from "./tenant-context.js";

const delay = () => new Promise<void>((resolve) => setImmediate(resolve));

function fixture() {
  const observed: Array<{ operation: string; before: string | undefined; after: string | undefined }> = [];
  const inspect = async (operation: string) => {
    const before = currentTenant();
    await delay();
    const after = currentTenant();
    observed.push({ operation, before, after });
    return after ?? "local";
  };
  const store = new BrowserSessionStore({ open: async () => ({
    drivable: { close: async () => undefined },
    driver: { currentUrl: () => "https://example.com" },
  }) as never });
  const deps: ServerDeps = {
    version: "fixture", get tenantId() { return currentTenant() ?? "local"; },
    registry: { recordRequest: async () => inspect("registry") } as never,
    fetchHtml: async () => { const tenant = await inspect("fetch"); return `<p>${tenant}</p>`; },
    authList: async () => [{ domain: await inspect("session-list"), cookieCount: 1, savedAt: "2026-01-01" }],
    authSave: async (domain) => { await inspect("session-save"); return { domain, cookieCount: 1 }; },
    authDelete: async () => { await inspect("session-delete"); return 1; },
    accountList: async () => { await inspect("account-list"); return []; },
    resolveStorageState: async () => { await inspect("storage-state"); return undefined; },
    browserSessions: store,
  };
  const factory = createHttpRequestServerFactory(deps, store);
  const resources: Array<{ client: Client; server: ReturnType<typeof factory> }> = [];
  async function connect(tenant: string) {
    // Construction/authentication ends before the SDK invokes its callbacks.
    const server = runWithTenant(tenant, factory);
    const client = new Client({ name: "fixture", version: "1" });
    resources.push({ client, server });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    return client;
  }
  async function close() {
    await Promise.all(resources.flatMap(({ client, server }) => [client.close(), server.close()]));
    await store.dispose();
  }
  return { observed, connect, close, factory, deps };
}

const fixtures: Array<ReturnType<typeof fixture>> = [];
beforeEach(() => { vi.stubEnv("DATABASE_URL", ""); });
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((f) => f.close()));
  vi.unstubAllEnvs();
});
function setup() { const f = fixture(); fixtures.push(f); return f; }

describe("HTTP MCP callback tenant ownership", () => {
  it("keeps concurrent saved-session lists in their captured tenants after auth returns", async () => {
    const f = setup();
    const [a, b] = await Promise.all([f.connect("tenant-a"), f.connect("tenant-b")]);
    expect(currentTenant()).toBeUndefined();
    const results = await Promise.all([a, b].map((client) => client.callTool({ name: "hypercrawl_auth_list", arguments: {} })));
    for (const [index, result] of results.entries()) {
      expect((result.content as Array<{ text: string }>)[0]!.text).toContain(index === 0 ? "tenant-a" : "tenant-b");
    }
    expect(f.observed).toEqual(expect.arrayContaining([
      { operation: "session-list", before: "tenant-a", after: "tenant-a" },
      { operation: "session-list", before: "tenant-b", after: "tenant-b" },
    ]));
    expect(currentTenant()).toBeUndefined();
  });

  it("uses the captured HTTP tenant even when another ambient tenant invokes callbacks", async () => {
    const f = setup(); const client = await f.connect("tenant-a");
    await runWithTenant("tenant-b", () => client.callTool({ name: "hypercrawl_auth_save", arguments: { domain: "example.com" } }));
    expect(f.observed).toEqual([{ operation: "session-save", before: "tenant-a", after: "tenant-a" }]);
    expect(currentTenant()).toBeUndefined();
  });

  it("rejects a blank captured tenant before session adapter work", async () => {
    const f = setup(); const client = await f.connect("   ");
    await expect(client.callTool({ name: "hypercrawl_auth_list", arguments: {} })).rejects.toThrow("tenant is required");
    expect(f.observed).toEqual([]);
  });

  it("binds account adapters and session-backed fetches through their awaits", async () => {
    const f = setup(); const client = await f.connect("tenant-a");
    await client.callTool({ name: "hypercrawl_account_list", arguments: {} });
    await client.callTool({ name: "hypercrawl_browser_open", arguments: { url: "https://example.com" } });
    await client.callTool({ name: "hypercrawl_crawl", arguments: { url: "https://example.com", format: "html" } });
    expect(f.observed.map((record) => record.operation)).toEqual(expect.arrayContaining(["account-list", "storage-state", "fetch"]));
    for (const record of f.observed) {
      expect(record.before, record.operation).toBe("tenant-a");
      expect(record.after, record.operation).toBe("tenant-a");
    }
  });
});
