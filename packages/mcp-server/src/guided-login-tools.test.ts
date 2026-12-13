import { describe, it, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Registry } from "@hypercrawl/registry";
import { createServer } from "./index.js";
import type { GuidedLoginStore } from "./guided-login.js";

async function client(guidedLogin?: GuidedLoginStore) {
  const server = createServer({ registry: {} as Registry, tenantId: "tenant-a", version: "0.0.0-test", ...(guidedLogin ? { guidedLogin } : {}) } as never);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(b), c.connect(a)]);
  return c;
}

const text = (res: unknown) => ((res as { content: Array<{ text: string }> }).content[0]!.text);

describe("guided login tools", () => {
  it("starts a login in the calling tenant and returns the live link", async () => {
    const start = vi.fn(async () => ({ loginId: "id", liveUrl: "https://hc/live/id", state: "waiting" }));
    const c = await client({ start, status: vi.fn() } as unknown as GuidedLoginStore);
    const res = await c.callTool({ name: "hypercrawl_auth_login_start", arguments: { platform: "x", label: "alice" } });
    expect(start).toHaveBeenCalledWith({ platform: "x", label: "alice", tenantId: "tenant-a" });
    expect(text(res)).toContain("https://hc/live/id");
  });

  it("reports status, and says so plainly when the login is unknown", async () => {
    const status = vi.fn((id: string) => (id === "id" ? { loginId: "id", state: "saved" } : undefined));
    const c = await client({ start: vi.fn(), status } as unknown as GuidedLoginStore);
    expect(text(await c.callTool({ name: "hypercrawl_auth_login_status", arguments: { loginId: "id" } }))).toContain("saved");
    const missing = await c.callTool({ name: "hypercrawl_auth_login_status", arguments: { loginId: "nope" } });
    expect(missing.isError).toBe(true);
  });

  it("refuses to start when the server has no login store", async () => {
    const c = await client();
    const res = await c.callTool({ name: "hypercrawl_auth_login_start", arguments: { platform: "x", label: "a" } });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("not wired");
  });
});
