import { describe, it, expect, vi } from "vitest";
import { BrowserSessionStore } from "./browser-sessions.js";
import { saveBrowserLogin } from "./browser-login.js";
import { createServer } from "./index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const cookie = { name: "session", value: "private-session", domain: ".example.com", path: "/", secure: true };
async function fixture(url = "https://www.example.com/feed", backend = "playwright") {
  const cookies = vi.fn(async () => [cookie, { ...cookie, domain: ".other.com" }]);
  const context = () => ({ cookies });
  const store = new BrowserSessionStore({ open: async () => ({
    drivable: { page: backend === "playwright" ? { context } : { browserContext: context }, close: async () => {} },
    driver: { currentUrl: () => url },
  }) as never });
  return { store, id: await store.open({}, "tenant-a"), cookies };
}
describe("owned browser login capture", () => {
  it.each(["playwright", "puppeteer"])("captures only the requested domain in %s and returns metadata", async (backend) => {
    const { store, id } = await fixture(undefined, backend);
    const save = vi.fn(async (domain: string) => ({ domain, cookieCount: 1, secret: "must-not-return" }));
    expect(await saveBrowserLogin(store, id, "tenant-a", "example.com", save)).toEqual({ domain: "example.com", cookieCount: 1 });
    expect(save).toHaveBeenCalledWith("example.com", [cookie]);
  });
  it("denies another tenant before reading cookies or saving", async () => {
    const { store, id, cookies } = await fixture();
    const save = vi.fn();
    await expect(saveBrowserLogin(store, id, "tenant-b", "example.com", save)).rejects.toThrow("this tenant");
    expect(cookies).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
  });
  it.each(["https://evilexample.com/feed", "http://example.com/feed", "https://www.example.com/login", "https://www.example.com/checkpoint/challenge"])("rejects wrong domains and login barriers: %s", async (url) => {
    const { store, id, cookies } = await fixture(url);
    await expect(saveBrowserLogin(store, id, "tenant-a", "example.com", vi.fn())).rejects.toThrow();
    expect(cookies).not.toHaveBeenCalled();
  });
  it("rejects empty captured sessions", async () => {
    const { store, id, cookies } = await fixture(); cookies.mockResolvedValue([]);
    const save = vi.fn();
    await expect(saveBrowserLogin(store, id, "tenant-a", "example.com", save)).rejects.toThrow("no cookies");
    expect(save).not.toHaveBeenCalled();
  });
  it("routes MCP session capture to the encrypted importer without the extension bridge", async () => {
    const { store, id } = await fixture();
    const bridge = vi.fn(); const save = vi.fn(async (domain: string) => ({ domain, cookieCount: 1, droppedOversized: [] }));
    const server = createServer({ version: "test", tenantId: "tenant-a", registry: {} as never, fetchHtml: async () => "", browserSessions: store, authSave: bridge, authImport: save });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "agent", version: "test" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const result = await client.callTool({ name: "hypercrawl_auth_save", arguments: { domain: "example.com", sessionId: id } });
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result)).toContain('cookieCount');
      expect(JSON.stringify(result)).not.toContain(cookie.value);
      expect(save).toHaveBeenCalledWith("example.com", [cookie]); expect(bridge).not.toHaveBeenCalled();
    } finally { await client.close(); await server.close(); await store.closeAll(); }
  });
});
