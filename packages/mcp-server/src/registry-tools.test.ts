import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Registry } from "@hypercrawl/registry";
import type { Template, ToolDef } from "@hypercrawl/shared";
import { hasContainerRuntime } from "../../registry/src/test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "../../registry/src/runtime-test-helpers.js";
import { createServer } from "./index.js";

const RUN = hasContainerRuntime();
let env: RuntimeTestEnv | undefined;
let reg: Registry;

const meta = { domain: "shop.test", url_pattern: "shop.test/p/{id}", version: 1, generated_at: "2026-10-01T00:00:00Z" };
const extract = (name: string): ToolDef => ({
  name,
  description: `${name} tool`,
  inputSchema: {},
  _ghost_meta: { ...meta, type: "extract", selectors: { title: { primary: { method: "by_data", selector: "h1", confidence: 0.9 }, fallbacks: [] } } },
});
const api: ToolDef = {
  name: "shop_api",
  description: "saved request",
  inputSchema: {},
  _ghost_meta: { ...meta, url_pattern: "shop.test/api", type: "api", request: { url: "https://shop.test/api", method: "POST", headers: { Cookie: "sid=s3cret", Authorization: "Bearer t0k", Accept: "json" }, body: "token=abc" } },
};
const tmpl = (pattern: string, tools: ToolDef[]): Template => ({
  domain: "shop.test", url_pattern: pattern, template_version: "1.0.0", version: 1, hit_count: 0,
  created_at: "2026-10-01T00:00:00.000Z", updated_at: "2026-10-01T00:00:00.000Z", tools,
});

async function client(tenantId: string) {
  const server = createServer({ registry: reg, tenantId, version: "0.0.0-test", fetchHtml: async () => "" } as never);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(b), c.connect(a)]);
  return c;
}
const text = (res: unknown) => (res as { content: Array<{ text: string }> }).content[0]!.text;

if (RUN) beforeAll(async () => {
  env = await startRuntimeTestDb(["A", "B"]);
  reg = new Registry(env.db);
}, 180_000);
if (RUN) beforeEach(async () => {
  await env!.admin.query("DELETE FROM hypercrawl.registry_entries");
  await reg.upsert("A", tmpl("shop.test/p/{id}", [extract("shop_title"), extract("shop_price")]));
  await reg.upsert("A", tmpl("shop.test/api", [api]));
});
if (RUN) afterAll(async () => stopRuntimeTestDb(env));

describe.skipIf(!RUN)("saved scraper tools", () => {
  it("hypercrawl_tool_get returns the full definition with credentials redacted", async () => {
    const res = await (await client("A")).callTool({ name: "hypercrawl_tool_get", arguments: { domain: "shop.test", tool: "shop_api" } });
    expect(res.isError).toBeFalsy();
    const body = JSON.parse(text(res));
    expect(body).toMatchObject({ domain: "shop.test", url_pattern: "shop.test/api", version: 1, sibling_tools: [] });
    expect(body.tool._ghost_meta.request.headers).toEqual({ Cookie: "[redacted]", Authorization: "[redacted]", Accept: "json" });
    expect(body.tool._ghost_meta.request.bodyBytes).toBe(9);
    expect(text(res)).not.toMatch(/s3cret|t0k|token=abc/);
    const sel = JSON.parse(text(await (await client("A")).callTool({ name: "hypercrawl_tool_get", arguments: { domain: "shop.test", tool: "shop_title" } })));
    expect(sel.tool._ghost_meta.selectors.title.primary.selector).toBe("h1");
    expect(sel.sibling_tools).toEqual(["shop_price"]);
  });

  it("hypercrawl_tool_get fails loudly for a missing tool and for another tenant's tool", async () => {
    for (const [tenant, tool] of [["A", "nope"], ["B", "shop_api"]] as const) {
      const res = await (await client(tenant)).callTool({ name: "hypercrawl_tool_get", arguments: { domain: "shop.test", tool } });
      expect(res.isError).toBe(true);
      expect(text(res)).toBe(`Tool ${tool} not found for shop.test.`);
    }
  });

  it("hypercrawl_tool_delete removes one tool and keeps its siblings", async () => {
    const res = await (await client("A")).callTool({ name: "hypercrawl_tool_delete", arguments: { domain: "shop.test", tool: "shop_title" } });
    expect(JSON.parse(text(res))).toMatchObject({ deleted: "shop_title", template_deleted: false, remaining_tools: ["shop_price"] });
    const row = await reg.get("A", "shop.test", "shop.test/p/{id}");
    expect(row!.tools.map((t) => t.name)).toEqual(["shop_price"]);
    expect(row!.version).toBe(2);
  });

  it("hypercrawl_tool_delete removes the template row when it held the last tool", async () => {
    const res = await (await client("A")).callTool({ name: "hypercrawl_tool_delete", arguments: { domain: "shop.test", tool: "shop_api" } });
    expect(JSON.parse(text(res))).toMatchObject({ deleted: "shop_api", template_deleted: true, remaining_tools: [] });
    expect(await reg.get("A", "shop.test", "shop.test/api")).toBeNull();
    const again = await (await client("A")).callTool({ name: "hypercrawl_tool_delete", arguments: { domain: "shop.test", tool: "shop_api" } });
    expect(again.isError).toBe(true);
  });

  it("tenant B cannot delete or rename tenant A's tools", async () => {
    const c = await client("B");
    const del = await c.callTool({ name: "hypercrawl_tool_delete", arguments: { domain: "shop.test", tool: "shop_api" } });
    const ren = await c.callTool({ name: "hypercrawl_tool_rename", arguments: { domain: "shop.test", tool: "shop_title", new_name: "x" } });
    expect(del.isError).toBe(true);
    expect(text(del)).toBe("Tool shop_api not found for shop.test.");
    expect(ren.isError).toBe(true);
    expect(text(ren)).toBe("Tool shop_title not found for shop.test.");
    expect((await reg.get("A", "shop.test", "shop.test/api"))!.tools).toHaveLength(1);
    expect((await reg.get("A", "shop.test", "shop.test/p/{id}"))!.tools.map((t) => t.name)).toEqual(["shop_title", "shop_price"]);
    expect(await reg.listAll("B")).toEqual([]);
  });

  it("hypercrawl_tool_rename renames one tool and refuses a taken name", async () => {
    const c = await client("A");
    const taken = await c.callTool({ name: "hypercrawl_tool_rename", arguments: { domain: "shop.test", tool: "shop_title", new_name: "shop_api" } });
    expect(taken.isError).toBe(true);
    expect(text(taken)).toContain("already exists");
    const res = await c.callTool({ name: "hypercrawl_tool_rename", arguments: { domain: "shop.test", tool: "shop_title", new_name: "shop_heading" } });
    expect(JSON.parse(text(res))).toMatchObject({ renamed: "shop_title", to: "shop_heading" });
    expect((await reg.get("A", "shop.test", "shop.test/p/{id}"))!.tools.map((t) => t.name)).toEqual(["shop_heading", "shop_price"]);
  });
});
