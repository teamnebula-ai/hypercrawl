import { describe, it, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Registry } from "@hypercrawl/registry";
import { createServer } from "./index.js";

async function client(deps: Record<string, unknown>) {
  const server = createServer({ registry: {} as Registry, tenantId: "tenant-a", version: "0.0.0-test", ...deps } as never);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(b), c.connect(a)]);
  return c;
}

const text = (res: unknown) => (res as { content: Array<{ text: string }> }).content[0]!.text;

describe("hypercrawl_account_remove", () => {
  it("removes exactly the named account and reports the count", async () => {
    const accountRemove = vi.fn(async () => 1);
    const c = await client({ accountRemove });
    const res = await c.callTool({ name: "hypercrawl_account_remove", arguments: { platform: "x", label: "burner-1" } });
    expect(accountRemove).toHaveBeenCalledWith({ platform: "x", label: "burner-1" });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(text(res))).toEqual({ platform: "x", label: "burner-1", removed: 1 });
  });

  it("fails loudly when no account matched, instead of reporting success", async () => {
    const c = await client({ accountRemove: vi.fn(async () => 0) });
    const res = await c.callTool({ name: "hypercrawl_account_remove", arguments: { platform: "x", label: "nope" } });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("nothing removed");
  });

  it("says it is not wired rather than pretending", async () => {
    const res = await (await client({})).callTool({ name: "hypercrawl_account_remove", arguments: { platform: "x", label: "a" } });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("not wired");
  });
});

describe("hypercrawl_auth_delete", () => {
  it("deletes the stored session for exactly one domain", async () => {
    const authDelete = vi.fn(async () => 1);
    const c = await client({ authDelete });
    const res = await c.callTool({ name: "hypercrawl_auth_delete", arguments: { domain: "linkedin.com" } });
    expect(authDelete).toHaveBeenCalledWith("linkedin.com");
    expect(JSON.parse(text(res))).toEqual({ domain: "linkedin.com", removed: 1 });
  });

  it("fails loudly when no session was stored for the domain", async () => {
    const c = await client({ authDelete: vi.fn(async () => 0) });
    const res = await c.callTool({ name: "hypercrawl_auth_delete", arguments: { domain: "example.com" } });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("nothing deleted");
  });

  it("refuses an empty domain before touching the store", async () => {
    const authDelete = vi.fn(async () => 1);
    const res = await (await client({ authDelete })).callTool({ name: "hypercrawl_auth_delete", arguments: { domain: "" } });
    expect(res.isError).toBe(true);
    expect(authDelete).not.toHaveBeenCalled();
  });
});
