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
      .toEqual({ source: "collector", cookieCount: 1, collector: "live" });
    expect(authLoad).not.toHaveBeenCalled();
  });
  it.each([
    [undefined, "not_connected", /collector not connected/],
    [unavailable, "unavailable", /collector unavailable/],
    [async () => [], "empty", /nothing received/],
  ] as const)("names the Collector gap when falling back to a saved session", async (getCookies, collector, signal) => {
    const now = Date.parse("2026-12-09T00:00:00.000Z");
    const stored = { ...saved, savedAt: "2026-12-08T00:00:00.000Z" };
    const access = await cookieAccess("example.com", { getCookies, authLoad: async () => stored }, now);
    expect(access).toMatchObject({
      source: "stored", cookieCount: 1, collector, savedAt: "2026-12-08T00:00:00.000Z", ageSeconds: 86400,
    });
    expect(access.warning).toMatch(signal);
    expect(access.warning).toMatch(/not a fresh sync/);
    expect(JSON.stringify(access)).not.toContain("synthetic-secret");
  });
  it("marks an old stored fallback stale and still withholds cookie values", async () => {
    const now = Date.parse("2026-12-09T00:00:00.000Z");
    const access = await cookieAccess("facebook.com", {
      getCookies: unavailable,
      authLoad: async () => ({ ...saved, savedAt: "2026-10-13T00:00:00.000Z" }),
    }, now);
    expect(access).toMatchObject({ source: "stored", collector: "unavailable", stale: true });
    expect(access.warning).toMatch(/2026-10-13/);
    expect(JSON.stringify(access)).not.toContain("synthetic-secret");
  });
  it("fails a stored session that already hit a sign-in page", async () => {
    await expect(cookieAccess("facebook.com", {
      getCookies: unavailable,
      authLoad: async () => ({ ...saved, savedAt: "2026-10-13T00:00:00.000Z", failedAt: "2026-12-08T02:00:00.000Z" }),
    })).rejects.toThrow(/expired: a previous open landed on the sign-in page/);
  });
  it("fails when an authentication cookie is past its expiry", async () => {
    const now = Date.parse("2026-12-09T00:00:00.000Z");
    await expect(cookieAccess("facebook.com", {
      getCookies: unavailable,
      authLoad: async () => ({
        cookies: [{ name: "c_user", expires: 1 }, { name: "xs", expires: 1 }],
        savedAt: "2026-10-13T00:00:00.000Z",
      }),
    }, now)).rejects.toThrow(/authentication cookie is past its expiry/);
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
    expect(results[0]).toMatchObject({ status: "fulfilled", value: { source: "stored", cookieCount: 1, collector: "not_connected" } });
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
      expect(JSON.parse(text)).toMatchObject({
        domain: "example.com", source: "stored", cookieCount: 1, collector: "unavailable",
      });
      expect(text).toMatch(/collector unavailable/);
      expect(text).toMatch(/not a fresh sync/);
      expect(text).not.toContain("synthetic-secret");
      expect(text).toContain("hypercrawl_browser_open");
    } finally { await client.close(); await server.close(); }
  });
});
