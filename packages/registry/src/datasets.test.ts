import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { withTenantContext, type Db } from "@hypercrawl/db";
import { DatasetStore } from "./datasets.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

const RUN = hasContainerRuntime();
let env: RuntimeTestEnv;
let store: DatasetStore;
async function seedRun(tenant = "A"): Promise<string> {
  return (await env.admin.query<{ id: string }>("INSERT INTO hypercrawl.runs(tenant_id, kind) VALUES ($1, 'crawl') RETURNING id", [tenant])).rows[0]!.id;
}
async function create(tenant = "A") {
  return store.create(tenant, { name: "results", runId: await seedRun(tenant) });
}
async function app<T>(tenant: string, fn: (scoped: DatasetStore) => Promise<T>): Promise<T> {
  return withTenantContext(tenant, (tx) => fn(new DatasetStore(tx as Db)));
}
if (RUN) beforeAll(async () => {
  env = await startRuntimeTestDb(["A", "B", "deleted", "delete-race"]);
  store = new DatasetStore(env.db);
}, 180_000);
if (RUN) afterAll(async () => { await stopRuntimeTestDb(env); });

describe.skipIf(!RUN)("DatasetStore with a restricted runtime login", () => {
  it("uses the service role from a non-superuser, non-inheriting login", async () => {
    expect((await env.db.execute(sql`SELECT current_user AS role, rolsuper, rolbypassrls, rolinherit
      FROM pg_roles WHERE rolname = session_user`)).rows)
      .toEqual([{ role: "hypercrawl_service", rolsuper: false, rolbypassrls: false, rolinherit: false }]);
  });

  it("creates and concurrently reuses one dataset without publishing the run", async () => {
    const runId = await seedRun();
    const [first, retry] = await Promise.all([
      store.create("A", { name: "first", runId }), store.create("A", { name: "retry", runId }),
    ]);
    expect(first.id).toBe(retry.id);
    expect(first.itemCount).toBe(0);
    expect((await env.db.execute(sql`SELECT dataset_id FROM hypercrawl.runs WHERE tenant_id = 'A' AND id = ${runId}`)).rows)
      .toEqual([{ dataset_id: null }]);
    expect(await app("A", (scoped) => scoped.get("A", first.id))).toMatchObject({ id: first.id, runId });
  });

  it("appends concurrent consecutive blocks and paginates in sequence order", async () => {
    const ds = await create();
    await Promise.all([store.append("A", ds.id, [1, 2]), store.append("A", ds.id, [3, 4])]);
    expect((await store.get("A", ds.id))!.itemCount).toBe(4);
    const rows = await app("A", (scoped) => scoped.items("A", ds.id, {}));
    expect(rows.map((row) => row.seq)).toEqual([1, 2, 3, 4]);
    expect(rows.map((row) => row.data).sort()).toEqual([1, 2, 3, 4]);
    expect((await store.items("A", ds.id, { limit: 2, offset: 2 })).map((row) => row.seq)).toEqual([3, 4]);
    expect(await store.items("A", ds.id, { limit: 0 })).toEqual([]);
    expect(await store.append("A", ds.id, [])).toBe(4);
  });

  it("supports same-tenant app writes inside the caller's transaction", async () => {
    const runId = await seedRun();
    const datasetId = await app("A", async (scoped) => {
      const ds = await scoped.create("A", { name: "app results", runId });
      expect(await scoped.append("A", ds.id, ["first", "second"])).toBe(2);
      expect(await scoped.replace("A", ds.id, ["replacement"])).toBe(1);
      expect(await scoped.items("A", ds.id, {})).toEqual([{ seq: 1, data: "replacement" }]);
      expect((await scoped.get("A", ds.id))!.itemCount).toBe(1);
      return ds.id;
    });
    expect((await new DatasetStore().get("A", datasetId))!.itemCount).toBe(1);
  });

  it("stores JSON null values through append and replace", async () => {
    const ds = await create();
    expect(await store.append("A", ds.id, [null])).toBe(1);
    expect(await store.items("A", ds.id, {})).toEqual([{ seq: 1, data: null }]);
    expect(await store.replace("A", ds.id, [null, "value"])).toBe(2);
    expect(await store.items("A", ds.id, {})).toEqual([{ seq: 1, data: null }, { seq: 2, data: "value" }]);
  });

  it("replaces results, resets sequences and writes across insert batches", async () => {
    const ds = await create();
    await store.append("A", ds.id, ["stale"]);
    const items = Array.from({ length: 1001 }, (_, index) => ({ index }));
    expect(await store.replace("A", ds.id, items)).toBe(1001);
    expect(await store.items("A", ds.id, { offset: 999 })).toEqual([
      { seq: 1000, data: { index: 999 } }, { seq: 1001, data: { index: 1000 } },
    ]);
    expect(await store.replace("A", ds.id, [])).toBe(0);
    expect(await store.items("A", ds.id, {})).toEqual([]);
    expect((await store.get("A", ds.id))!.itemCount).toBe(0);
  });

  it("rolls back a replacement when the second insert batch fails", async () => {
    const ds = await create();
    await store.append("A", ds.id, ["preserved"]);
    await env.admin.query("ALTER TABLE hypercrawl.dataset_items ADD CONSTRAINT fixture_reject CHECK (data <> '{\"reject\":true}'::jsonb)");
    try {
      await expect(store.replace("A", ds.id, [...Array(1000).fill("temporary"), { reject: true }])).rejects.toThrow();
      expect(await store.items("A", ds.id, {})).toEqual([{ seq: 1, data: "preserved" }]);
      expect((await store.get("A", ds.id))!.itemCount).toBe(1);
    } finally {
      await env.admin.query("ALTER TABLE hypercrawl.dataset_items DROP CONSTRAINT fixture_reject");
    }
  });

  it("fails closed on foreign runs, datasets and empty writes through the service client", async () => {
    const ds = await create("B");
    await store.append("B", ds.id, ["B"]);
    await expect(store.create("A", { name: "wrong", runId: ds.runId })).rejects.toThrow(/run not found/);
    expect(await store.get("A", ds.id)).toBeNull();
    expect(await store.items("A", ds.id, {})).toEqual([]);
    for (const method of ["append", "replace"] as const) {
      await expect(store[method]("A", ds.id, [])).rejects.toThrow(/not found/);
      await expect(store[method]("A", ds.id, ["wrong"])).rejects.toThrow(/not found/);
    }
    await expect(store.append("A", randomUUID(), [])).rejects.toThrow(/not found/);
    expect(await store.items("B", ds.id, {})).toEqual([{ seq: 1, data: "B" }]);
  });

  it("uses the app transaction's tenant even when callers supply another tenant", async () => {
    const ds = await create("B");
    await store.append("B", ds.id, ["B"]);
    expect(await app("A", (scoped) => scoped.get("B", ds.id))).toBeNull();
    expect(await app("A", (scoped) => scoped.items("B", ds.id, {}))).toEqual([]);
    await expect(app("A", (scoped) => scoped.append("B", ds.id, ["wrong"]))).rejects.toThrow(/tenant is not active/);
    await expect(app("A", (scoped) => scoped.create("B", { name: "wrong", runId: ds.runId }))).rejects.toThrow(/tenant is not active/);
    expect(await app("B", (scoped) => scoped.items("B", ds.id, {}))).toEqual([{ seq: 1, data: "B" }]);
  });

  it.each(["owner points elsewhere", "other run points here"])("rejects non-reciprocal run links: %s", async (kind) => {
    const ds = await create();
    const other = await create();
    await store.append("A", ds.id, ["preserved"]);
    const runId = kind === "owner points elsewhere" ? ds.runId : other.runId;
    const datasetId = kind === "owner points elsewhere" ? other.id : ds.id;
    await env.admin.query("UPDATE hypercrawl.runs SET dataset_id = $1 WHERE tenant_id = 'A' AND id = $2", [datasetId, runId]);
    expect(await store.get("A", ds.id)).toBeNull();
    expect(await store.items("A", ds.id, {})).toEqual([]);
    await expect(store.create("A", { name: "retry", runId: ds.runId })).rejects.toThrow(/relationship/);
    await expect(store.append("A", ds.id, [])).rejects.toThrow(/relationship/);
    await expect(store.replace("A", ds.id, [])).rejects.toThrow(/relationship/);
    await env.admin.query("UPDATE hypercrawl.runs SET dataset_id = NULL WHERE tenant_id = 'A' AND id = $1", [runId]);
    expect(await store.items("A", ds.id, {})).toEqual([{ seq: 1, data: "preserved" }]);
    await env.admin.query("UPDATE hypercrawl.runs SET dataset_id = $1 WHERE tenant_id = 'A' AND id = $2", [ds.id, ds.runId]);
    expect(await store.get("A", ds.id)).toMatchObject({ id: ds.id, runId: ds.runId });
  });

  it("hides soft-deleted tenants and rejects their writes without changing results", async () => {
    const ds = await create("deleted");
    await store.append("deleted", ds.id, ["preserved"]);
    await env.admin.query("UPDATE hypercrawl.tenants SET deleted_at = now() WHERE id = 'deleted'");
    expect(await store.get("deleted", ds.id)).toBeNull();
    expect(await store.items("deleted", ds.id, {})).toEqual([]);
    await expect(store.create("deleted", { name: "retry", runId: ds.runId })).rejects.toThrow(/not active/);
    await expect(store.append("deleted", ds.id, [])).rejects.toThrow(/not active/);
    await expect(store.replace("deleted", ds.id, [])).rejects.toThrow(/not active/);
    await expect(app("deleted", (scoped) => scoped.get("deleted", ds.id))).resolves.toBeNull();
    expect((await env.db.execute(sql`SELECT data FROM hypercrawl.dataset_items WHERE tenant_id = 'deleted' AND dataset_id = ${ds.id}`)).rows)
      .toEqual([{ data: "preserved" }]);
  });

  it("holds the active tenant until a blocked append commits, then allows soft deletion", async () => {
    const ds = await create("delete-race");
    await env.admin.query("BEGIN");
    await env.admin.query("SELECT id FROM hypercrawl.runs WHERE tenant_id = 'delete-race' AND id = $1 FOR UPDATE", [ds.runId]);
    const appended = store.append("delete-race", ds.id, ["before deletion"]);
    let deletion: Promise<unknown> | undefined;
    async function waiting(count: number): Promise<boolean> {
      const user = new URL(env.runtimeUri).username;
      for (let attempt = 0; attempt < 100; attempt++) {
        await env.admin.query("SELECT pg_stat_clear_snapshot()");
        const result = await env.admin.query<{ count: number }>("SELECT count(*)::int FROM pg_stat_activity WHERE usename = $1 AND wait_event_type = 'Lock'", [user]);
        if (result.rows[0]!.count >= count) return true;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return false;
    }
    try {
      expect(await waiting(1)).toBe(true);
      deletion = env.pool.query("UPDATE hypercrawl.tenants SET deleted_at = now() WHERE id = 'delete-race'");
      expect(await waiting(2)).toBe(true);
    } finally {
      await env.admin.query("COMMIT");
      await appended;
      await deletion;
    }
    expect(await appended).toBe(1);
    expect(await store.get("delete-race", ds.id)).toBeNull();
    expect((await env.db.execute(sql`SELECT data FROM hypercrawl.dataset_items WHERE tenant_id = 'delete-race' AND dataset_id = ${ds.id}`)).rows)
      .toEqual([{ data: "before deletion" }]);
  });

  it("rejects invalid scope, batches, counts and pagination", async () => {
    const ds = await create();
    await expect(store.get(" ", ds.id)).rejects.toThrow(/nonempty tenant/);
    await expect(store.get("A", "not-a-uuid")).rejects.toThrow(/valid record/);
    await expect(store.create("A", { name: " ", runId: ds.runId })).rejects.toThrow(/name/);
    await expect(store.append("A", ds.id, null as unknown as unknown[])).rejects.toThrow(/array/);
    await expect(store.replace("A", ds.id, [undefined])).rejects.toThrow(/JSON-serializable/);
    await expect(store.items("A", ds.id, null as unknown as {})).rejects.toThrow(/object/);
    for (const query of [{ limit: -1 }, { offset: 0.5 }, { limit: Infinity }, { offset: 2_147_483_648 }]) {
      await expect(store.items("A", ds.id, query)).rejects.toThrow(/pagination/);
    }
    await env.admin.query("UPDATE hypercrawl.datasets SET item_count = 2147483647 WHERE tenant_id = 'A' AND id = $1", [ds.id]);
    await expect(store.append("A", ds.id, [1])).rejects.toThrow(/count/);
    expect(await store.items("A", ds.id, {})).toEqual([]);
  });
});
