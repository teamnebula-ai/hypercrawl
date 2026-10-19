import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { closeAppDb, closeDb } from "@hypercrawl/db";
import { SnapshotStore, type Registry } from "@hypercrawl/registry";
import { hasContainerRuntime } from "../../registry/src/test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "../../registry/src/runtime-test-helpers.js";
import { createServer } from "./index.js";
import { registerTrackTools } from "./track-tools.js";

const RUN = hasContainerRuntime();
let env: RuntimeTestEnv | undefined;
let store: SnapshotStore;

const hashes = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`https://x.test/p${i}`, `h${i}`]));

async function connect(server: McpServer) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(b), c.connect(a)]);
  return c;
}
// The real wiring: createServer builds its SnapshotStore from DATABASE_URL (set by the runtime fixture).
const client = (tenantId: string) =>
  connect(createServer({ registry: {} as Registry, tenantId, version: "0.0.0-test", fetchHtml: async () => "" } as never) as McpServer);
const text = (res: unknown) => (res as { content: Array<{ text: string }> }).content[0]!.text;

if (RUN) beforeAll(async () => {
  env = await startRuntimeTestDb(["A", "B"]);
  store = new SnapshotStore(env.db);
}, 180_000);
if (RUN) beforeEach(async () => {
  await env!.admin.query("DELETE FROM hypercrawl.crawl_snapshots");
  await store.saveSnapshot("A", { streamKey: "docs", intent: "markdown", seedUrl: "https://x.test/docs", hashes: hashes(2) });
  await store.saveSnapshot("A", { streamKey: "big", intent: "data", seedUrl: "https://x.test/", hashes: hashes(150) });
});
if (RUN) afterAll(async () => {
  await Promise.allSettled([closeDb(), closeAppDb()]);
  await stopRuntimeTestDb(env);
});

describe.skipIf(!RUN)("change-tracking baseline tools", () => {
  it("hypercrawl_track_list lists only the caller's streams with page counts", async () => {
    const body = JSON.parse(text(await (await client("A")).callTool({ name: "hypercrawl_track_list", arguments: {} })));
    expect(body.count).toBe(2);
    expect(body.streams).toEqual([
      { stream: "big", intent: "data", seedUrl: "https://x.test/", pageCount: 150, updatedAt: expect.any(String) },
      { stream: "docs", intent: "markdown", seedUrl: "https://x.test/docs", pageCount: 2, updatedAt: expect.any(String) },
    ]);
    const other = JSON.parse(text(await (await client("B")).callTool({ name: "hypercrawl_track_list", arguments: {} })));
    expect(other).toEqual({ count: 0, streams: [] });
  });

  it("hypercrawl_track_get returns a small baseline whole and truncates a large one", async () => {
    const c = await client("A");
    const small = JSON.parse(text(await c.callTool({ name: "hypercrawl_track_get", arguments: { stream: "docs" } })));
    expect(small).toMatchObject({ stream: "docs", pageCount: 2, truncated: false, pages: hashes(2) });
    const big = JSON.parse(text(await c.callTool({ name: "hypercrawl_track_get", arguments: { stream: "big" } })));
    expect(big).toMatchObject({ stream: "big", pageCount: 150, truncated: true });
    expect(Object.keys(big.pages)).toHaveLength(100);
  });

  it("hypercrawl_track_get fails loudly for a missing stream and for another tenant's stream", async () => {
    for (const [tenant, key] of [["A", "nope"], ["B", "docs"]] as const) {
      const res = await (await client(tenant)).callTool({ name: "hypercrawl_track_get", arguments: { stream: key } });
      expect(res.isError).toBe(true);
      expect(text(res)).toBe(`Tracking stream ${key} not found.`);
    }
  });

  it("hypercrawl_track_delete removes one stream and fails on a second attempt", async () => {
    const c = await client("A");
    const res = await c.callTool({ name: "hypercrawl_track_delete", arguments: { stream: "docs" } });
    expect(JSON.parse(text(res))).toEqual({ stream: "docs", deleted: true });
    expect(await store.loadSnapshot("A", "docs")).toBeNull();
    expect(await store.loadSnapshot("A", "big")).not.toBeNull();
    const again = await c.callTool({ name: "hypercrawl_track_delete", arguments: { stream: "docs" } });
    expect(again.isError).toBe(true);
    expect(text(again)).toBe("Tracking stream docs not found; nothing deleted.");
  });

  it("tenant B cannot delete tenant A's stream", async () => {
    const res = await (await client("B")).callTool({ name: "hypercrawl_track_delete", arguments: { stream: "docs" } });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe("Tracking stream docs not found; nothing deleted.");
    expect(await store.loadSnapshot("A", "docs")).not.toBeNull();
  });
});

describe("change-tracking tools without a database", () => {
  it("fail loudly instead of returning an empty list", async () => {
    const server = new McpServer({ name: "t", version: "0" });
    registerTrackTools(server, { tenantId: () => "A" });
    const c = await connect(server);
    for (const [name, args] of [["hypercrawl_track_list", {}], ["hypercrawl_track_get", { stream: "s" }], ["hypercrawl_track_delete", { stream: "s" }]] as const) {
      const res = await c.callTool({ name, arguments: args });
      expect(res.isError).toBe(true);
      expect(text(res)).toContain("requires the database");
    }
  });
});
