import { describe, it, expect } from "vitest";
import { Script } from "node:vm";
import { createHash } from "node:crypto";
import { CONNECT_PAGE, serveConnectPage } from "./connect-page.js";

describe("hosted login page", () => {
  it("serves a parseable script with a matching CSP and no browser credentials", () => {
    const headers: Record<string, string> = {}; let html = "";
    const req = { method: "GET", url: "/connect" };
    const res = { setHeader: (key: string, value: string) => { headers[key] = value; }, end: (value: string) => { html = value; } };
    expect(serveConnectPage(req as never, res as never)).toBe(true);
    const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
    expect(() => new Script(script)).not.toThrow();
    expect(headers["Content-Security-Policy"]).toContain(createHash("sha256").update(script).digest("base64"));
    expect(headers["Cache-Control"]).toBe("no-store");
    expect(html).not.toContain("localStorage"); expect(html).not.toContain("sessionStorage");
    expect(html).toBe(CONNECT_PAGE);
  });
  it("calls only tools on the default verb surface", async () => {
    const { TOOLSETS, DEFAULT_TOOLSETS } = await import("../../mcp-server/src/toolsets.js");
    const called = [...CONNECT_PAGE.matchAll(/rpc\('([a-z_]+)'/g)].map((m) => m[1]!);
    expect(called.length).toBeGreaterThan(0);
    const listed = new Set(TOOLSETS[DEFAULT_TOOLSETS[0]]);
    expect(called.filter((name) => !listed.has(name))).toEqual([]);
    expect(new Set(called)).toEqual(new Set(["hypercrawl_session", "hypercrawl_act"]));
  });
  it.each([["POST", "/connect"], ["GET", "/mcp"]])("leaves %s %s to the existing handler", (method, url) => {
    expect(serveConnectPage({ method, url } as never, {} as never)).toBe(false);
  });
});
