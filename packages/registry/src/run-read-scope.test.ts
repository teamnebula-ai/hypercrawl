import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withTenantContext } from "@hypercrawl/db";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { RunStore } from "./runs.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

describe.skipIf(!hasContainerRuntime())("RunStore active-tenant read boundary", () => {
  let env: RuntimeTestEnv, store: RunStore;
  beforeAll(async () => { env = await startRuntimeTestDb(); store = new RunStore(env.db); }, 180_000);
  beforeEach(async () => { await env.admin.query("DELETE FROM hypercrawl.runs; UPDATE hypercrawl.tenants SET deleted_at=NULL"); });
  afterAll(async () => { await stopRuntimeTestDb(env); });

  it("preserves live-tenant service and app reads, status filters, and limits", async () => {
    const first = await store.enqueue("A", "crawl"), second = await store.enqueue("A", "crawl");
    const foreign = await store.enqueue("B", "crawl");
    await env.admin.query("UPDATE hypercrawl.runs SET status='failed' WHERE id=$1", [second.id]);
    expect((await store.get("A", first.id))?.id).toBe(first.id);
    expect(await store.get("A", foreign.id)).toBeNull();
    expect((await store.list("A", { status: "queued" })).map((row) => row.id)).toEqual([first.id]);
    expect(await store.list("A", { limit: 1 })).toHaveLength(1);
    await withTenantContext("A", async (tx) => {
      const app = new RunStore(tx);
      expect((await app.get("A", first.id))?.id).toBe(first.id);
      expect((await app.list("A"))).toHaveLength(2);
      expect(await app.get("B", foreign.id)).toBeNull();
      expect(await app.list("B")).toEqual([]);
    });
  });

  it("hides retained runs for deleted tenants through service and app reads", async () => {
    const deleted = await store.enqueue("A", "crawl"), live = await store.enqueue("B", "crawl");
    await env.admin.query("UPDATE hypercrawl.tenants SET deleted_at=clock_timestamp() WHERE id='A'");
    expect(await store.get("A", deleted.id)).toBeNull();
    expect(await store.list("A")).toEqual([]);
    expect(await store.list("A", { status: "queued" })).toEqual([]);
    await withTenantContext("A", async (tx) => {
      expect(await new RunStore(tx).get("A", deleted.id)).toBeNull();
      expect(await new RunStore(tx).list("A")).toEqual([]);
    });
    expect((await store.get("B", live.id))?.id).toBe(live.id);
    expect((await env.admin.query("SELECT id FROM hypercrawl.runs WHERE tenant_id='A'")).rows).toEqual([{ id: deleted.id }]);
  });

  it("checks current tenant visibility after an observed restricted connection-pool wait", async () => {
    const run = await store.enqueue("A", "crawl");
    const pool = new Pool({ connectionString: env.runtimeUri, options: "-c role=hypercrawl_service", max: 1 });
    const reads = new RunStore(drizzle({ client: pool }) as unknown as typeof env.db), held = await pool.connect();
    const get = reads.get("A", run.id), list = reads.list("A");
    let waitError: unknown;
    try {
      for (let i = 0; pool.waitingCount < 2; i++) {
        if (i >= 100) throw new Error("Run reads did not reach the restricted pool wait");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await env.admin.query("UPDATE hypercrawl.tenants SET deleted_at=clock_timestamp() WHERE id='A'");
    } catch (error) { waitError = error; }
    finally { held.release(); }
    try {
      const result = await Promise.all([get, list]);
      if (waitError) throw waitError;
      expect(result).toEqual([null, []]);
    } finally { await pool.end(); }
  });
});
