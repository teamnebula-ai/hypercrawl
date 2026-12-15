/**
 * `hypercrawl_status action=scripts` lists action scripts only (Phase 8 C4). The
 * learned extraction tools it used to list stay reachable as `action=tools`
 * (and one tool as `action=tool`), which is where research keys reach them.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SCRIPT_LIBRARY, type ScriptCatalog } from "@hypercrawl/scripts";
import type { Template } from "@hypercrawl/shared";
import { createServer, type ServerDeps } from "./index.js";
import { BrowserSessionStore } from "./browser-sessions.js";
import { toolScope } from "./toolsets.js";

const store = new BrowserSessionStore({ open: async () => { throw new Error("no browser in tests"); }, maxSessions: 1 });
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

const NOW = "2026-10-13T00:00:00.000Z";
const TEMPLATE: Template = {
  domain: "shop.test", url_pattern: "shop.test/p", template_version: "1.0.0", version: 1, hit_count: 0, created_at: NOW, updated_at: NOW,
  tools: [{ name: "extract_price", description: "Read the price", inputSchema: {},
    _ghost_meta: { domain: "shop.test", url_pattern: "shop.test/p", version: 1, generated_at: NOW, type: "extract",
      selectors: { price: { primary: { method: "by_context", selector: ".price", confidence: 1 }, fallbacks: [] } } },
  }],
};

/** One authored script (x.post, on a fixture host), as the catalog would hold it. */
const catalog: ScriptCatalog = {
  get: async (id) => (id === "x.post" ? ({ id: "x.post", version: 3, site: { host: "x.test", hostAliases: [] } } as never) : undefined),
  put: async () => {},
  ids: async () => ["x.post"],
};

async function connect() {
  const deps = {
    version: "test", tenantId: "t", fetchHtml: async () => "<html></html>",
    registry: { listAll: async () => [TEMPLATE], findByDomain: async (_t: string, d: string) => (d === "shop.test" ? [TEMPLATE] : []) } as never,
    browserSessions: store, scriptCatalog: catalog,
  } as ServerDeps;
  const server = createServer({ ...deps, toolsets: "" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "status-scripts-test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  closers.push(() => Promise.all([client.close(), server.close()]));
  return client;
}

const textOf = (r: unknown) => ((r as { content: Array<{ text?: string }> }).content[0]?.text ?? "");

describe("hypercrawl_status action=scripts", () => {
  it("lists the action scripts, and no extraction tool", async () => {
    const client = await connect();
    const r = await client.callTool({ name: "hypercrawl_status", arguments: { action: "scripts" } });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(textOf(r)).not.toContain("extract_price");
    const body = JSON.parse(textOf(r)) as { scripts: Array<{ id: string; intent: string; authored: boolean; version?: number; host?: string }> };
    expect(body.scripts.map((s) => s.id).sort()).toEqual(SCRIPT_LIBRARY.map((e) => e.id).sort());
    const post = body.scripts.find((s) => s.id === "x.post")!;
    expect(post).toMatchObject({ intent: "post", authored: true, version: 3, host: "x.test" });
    expect(body.scripts.find((s) => s.id === "reddit.post")).toMatchObject({ authored: false });
  });

  it("filters by domain (the script's site)", async () => {
    const client = await connect();
    const r = await client.callTool({ name: "hypercrawl_status", arguments: { action: "scripts", domain: "reddit.com" } });
    const ids = (JSON.parse(textOf(r)) as { scripts: Array<{ id: string }> }).scripts.map((s) => s.id).sort();
    expect(ids).toEqual(["reddit.comment", "reddit.post"]);
  });

  it("is a read-scope state read", () => {
    expect(toolScope("hypercrawl_status", { action: "scripts" })).toBe("read");
  });
});

describe("extraction tools stay reachable", () => {
  it("action=tools lists the learned extraction tools (what action=scripts used to list)", async () => {
    const client = await connect();
    const r = await client.callTool({ name: "hypercrawl_status", arguments: { action: "tools" } });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(textOf(r)).toContain("extract_price");
    const one = await client.callTool({ name: "hypercrawl_status", arguments: { action: "tool", domain: "shop.test", tool: "extract_price" } });
    expect(one.isError, textOf(one)).toBeFalsy();
    expect(textOf(one)).toContain("extract_price");
  });
});
