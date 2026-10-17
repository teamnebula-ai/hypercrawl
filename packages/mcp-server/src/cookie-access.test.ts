import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServerDeps } from "./deps.js";
import { createServer } from "./index.js";
import { cookieAccess } from "./cookie-access.js";
import { currentTenant, runWithTenant } from "./tenant-context.js";

const saved = { cookies: [{ name: "sid", value: "synthetic-secret", domain: "example.com", path: "/" }], origins: [] };
const unavailable = async () => { throw new Error("bridge_unavailable: no extension connected"); };

describe("cookie access", () => {
  it("prefers a live Collector without consulting the saved store", async () => {
    const authLoad = vi.fn(async () => saved);
    expect(await cookieAccess("example.com", { getCookies: async () => [{ value: "synthetic-live" }], authLoad }))
      .toEqual({ source: "collector", cookieCount: 1 });
    expect(authLoad).not.toHaveBeenCalled();
  });
  it.each([undefined, unavailable, async () => []])("uses a saved session when the Collector is missing, disconnected or empty", async (getCookies) => {
    expect(await cookieAccess("example.com", { getCookies, authLoad: async () => saved }))
      .toEqual({ source: "stored", cookieCount: 1 });
  });
  it("does not mask a Collector permission refusal", async () => {
    const authLoad = vi.fn(async () => saved);
    await expect(cookieAccess("example.com", { getCookies: async () => { throw new Error("domain_not_allowed"); }, authLoad }))
      .rejects.toThrow("domain_not_allowed");
    expect(authLoad).not.toHaveBeenCalled();
  });
  it.each([null, { cookies: [], origins: [] }])("reports missing authentication when the store has no usable cookies", async (state) => {
    await expect(cookieAccess("example.com", { authLoad: async () => state })).rejects.toThrow("No cookies available");
  });
  it("propagates a store failure instead of pretending authentication is absent", async () => {
    await expect(cookieAccess("example.com", { authLoad: async () => { throw new Error("synthetic store unavailable"); } }))
      .rejects.toThrow("store unavailable");
  });
  it("does not answer a LinkedIn cookie check with the sign-in instructions", async () => {
    const authLoad = vi.fn(async () => saved);
    let message = "";
    try { await cookieAccess("www.linkedin.com", { authLoad }); } catch (e) { message = (e as Error).message; }
    expect(message).not.toBe("");
    // The sign-in steps are for people who have not saved yet; a saved login makes them wrong.
    expect(message).not.toContain("Three ways in");
    expect(message).not.toContain("press Connect LinkedIn");
    // It points at the check that actually reflects the server profile's sign-in state.
    expect(message).toContain("hypercrawl_linkedin_read");
    expect(authLoad).not.toHaveBeenCalled();
  });
  it("keeps concurrent lookups inside each caller's tenant", async () => {
    const authLoad = async () => { await Promise.resolve(); return currentTenant() === "A" ? saved : null; };
    const results = await Promise.allSettled(["A", "B"].map(tenant => runWithTenant(tenant, () => cookieAccess("example.com", { authLoad }))));
    expect(results[0]).toEqual({ status: "fulfilled", value: { source: "stored", cookieCount: 1 } });
    expect(results[1]!.status).toBe("rejected");
  });
  it("uses the saved-session fallback through the actual MCP handler without exposing values", async () => {
    const server = createServer(buildServerDeps({}, { version: "test", getCookies: unavailable, authLoad: async () => saved }));
    const client = new Client({ name: "synthetic-internal-agent", version: "test" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st); await client.connect(ct);
    try {
      const result = await client.callTool({ name: "hypercrawl_cookie_sync", arguments: { domain: "example.com" } });
      expect(result.isError).not.toBe(true);
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      expect(JSON.parse(text)).toMatchObject({ domain: "example.com", source: "stored", cookieCount: 1 });
      expect(text).not.toContain("synthetic-secret");
      expect(text).toContain("hypercrawl_browser_open");
    } finally { await client.close(); await server.close(); }
  });
});
