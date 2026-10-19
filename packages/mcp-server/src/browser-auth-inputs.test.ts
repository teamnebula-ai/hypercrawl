import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { DrivablePageOptions, StorageState } from "@hypercrawl/core";
import { describe, expect, it, vi } from "vitest";
import { registerBrowserTools } from "./browser-tools.js";
import { BrowserSessionStore } from "./browser-sessions.js";
import { buildServerDeps } from "./deps.js";
import { createServer } from "./index.js";
import { currentTenant, runWithTenant } from "./tenant-context.js";

const state = { cookies: [{ name: "sid", value: "synthetic", domain: ".example.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }], origins: [] };
async function fixture(resolveSession?: (domain: string) => Promise<typeof state | null>, resolveUrl?: (url: string) => Promise<typeof state | undefined>, useFactory = false) {
  const opened: DrivablePageOptions[] = [];
  const navigate = vi.fn(async () => ({ ok: true, detail: "navigated" }));
  const close = vi.fn(async () => undefined);
  const store = new BrowserSessionStore({ open: async (opts) => {
    opened.push(opts);
    return { drivable: { page: {} as never, close }, driver: { currentUrl: () => "https://example.com", navigate } as never };
  } });
  const server = useFactory
    ? createServer({ ...buildServerDeps({}, { version: "test", authLoad: resolveSession, resolveStorageState: resolveUrl }), browserSessions: store })
    : new McpServer({ name: "offline-auth-test", version: "test" });
  if (!useFactory) registerBrowserTools(server, store, resolveUrl, () => currentTenant() ?? "local", { resolveSession });
  const client = new Client({ name: "synthetic-agent", version: "test" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st); await client.connect(ct);
  const call = async (args: Record<string, unknown>, tenant = "local") => {
    const result = await runWithTenant(tenant, () => client.callTool({ name: "hypercrawl_browser_open", arguments: args }));
    return (result.content as Array<{ text: string }>)[0]!.text;
  };
  const dispose = async () => { await client.close(); await server.close(); await store.closeAll(); };
  return { opened, navigate, close, store, client, call, dispose };
}

describe("browser authentication over MCP", () => {
  it("reports anonymous selection without opening an authenticated context", async () => {
    const f = await fixture(); try { expect(JSON.parse(await f.call({})).auth).toBe("none"); expect(f.opened[0]!.storageState).toBeUndefined(); } finally { await f.dispose(); }
  });
  it("accepts inline state without a store and seeds before navigation", async () => {
    const f = await fixture(); try {
      const response = JSON.parse(await f.call({ storageState: state, url: "https://example.com/profile" }));
      expect(response.auth).toBe("inline"); expect(f.opened[0]!.storageState).toEqual(state);
      expect(f.navigate).toHaveBeenCalledWith({ url: "https://example.com/profile", waitUntil: "domcontentloaded" });
      expect(f.store.list("local")).toHaveLength(1);
    } finally { await f.dispose(); }
  });
  it("inline state wins over explicit host and automatic URL lookup", async () => {
    const host = vi.fn(async () => state); const url = vi.fn(async () => state);
    const f = await fixture(host, url); try {
      expect(JSON.parse(await f.call({ storageState: state, authDomain: "other.example", url: "https://example.com" })).auth).toBe("inline");
      expect(host).not.toHaveBeenCalled(); expect(url).not.toHaveBeenCalled();
    } finally { await f.dispose(); }
  });
  it("uses the requested host before opening even when the navigation host differs", async () => {
    const host = vi.fn(async () => state); const url = vi.fn(async () => state);
    const f = await fixture(host, url); try {
      expect(JSON.parse(await f.call({ authDomain: "example.com", url: "https://other.example" })).auth).toBe("session:example.com");
      expect(host).toHaveBeenCalledWith("example.com"); expect(url).not.toHaveBeenCalled(); expect(f.opened[0]!.storageState).toEqual(state);
    } finally { await f.dispose(); }
  });
  it.each(["unwired", "missing", "unavailable"])("refuses %s explicit session lookup before opening", async (kind) => {
    const resolver = kind === "unwired" ? undefined : async () => { if (kind === "unavailable") throw new Error("synthetic store unavailable"); return null; };
    const f = await fixture(resolver); try {
      const response = await f.call({ authDomain: "example.com" });
      expect(response).toMatch(/no session store|no stored session|store unavailable/);
      expect(f.opened).toHaveLength(0); expect(f.store.list("local")).toHaveLength(0);
    } finally { await f.dispose(); }
  });
  it("retains automatic URL session resolution", async () => {
    const url = vi.fn(async () => state); const f = await fixture(undefined, url); try {
      expect(JSON.parse(await f.call({ url: "https://example.com/profile" })).auth).toBe("session:example.com");
      expect(f.opened[0]!.storageState).toEqual(state);
    } finally { await f.dispose(); }
  });
  it("keeps concurrent stored sessions inside each request tenant", async () => {
    const resolver = async () => { await Promise.resolve(); return { ...state, cookies: [{ ...state.cookies[0]!, value: currentTenant()! }] }; };
    const f = await fixture(resolver); try {
      const results = await Promise.all([f.call({ authDomain: "example.com" }, "A"), f.call({ authDomain: "example.com" }, "B")]);
      expect(f.opened.map(x => ((x.storageState as StorageState).cookies[0] as { value: string }).value).sort()).toEqual(["A", "B"]);
      for (const [index, tenant] of ["A", "B"].entries()) { const id = JSON.parse(results[index]!).sessionId; expect(f.store.get(id, tenant)).toBeDefined(); expect(f.store.get(id, tenant === "A" ? "B" : "A")).toBeNull(); }
    } finally { await f.dispose(); }
  });
  it("closes an authenticated context when initial navigation fails", async () => {
    const f = await fixture(); f.navigate.mockRejectedValueOnce(new Error("synthetic navigation failed")); try {
      expect(await f.call({ storageState: state, url: "https://example.com" })).toContain("navigation failed");
      expect(f.close).toHaveBeenCalledOnce(); expect(f.store.list("local")).toHaveLength(0);
    } finally { await f.dispose(); }
  });
  it("wires host lookup through the server factory to the MCP handler", async () => {
    const host = vi.fn(async () => state); const f = await fixture(host, undefined, true); try {
      expect(JSON.parse(await f.call({ authDomain: "example.com" })).auth).toBe("session:example.com");
      expect(host).toHaveBeenCalledWith("example.com"); expect(f.opened[0]!.storageState).toEqual(state);
    } finally { await f.dispose(); }
  });
  it.each([{ authDomain: " " }, { storageState: { cookies: "invalid" } }])("rejects invalid authentication input at the SDK boundary", async (args) => {
    const f = await fixture(); try {
      expect(await f.call(args)).toMatch(/invalid|Invalid|Validation|validation/);
      expect(f.opened).toHaveLength(0);
    } finally { await f.dispose(); }
  });
  it("passes the host resolver through the shared dependency builder", () => {
    const authLoad = vi.fn(async () => state);
    const deps = buildServerDeps({}, { version: "test", authLoad });
    expect(deps.authLoad).toBe(authLoad);
  });
});
