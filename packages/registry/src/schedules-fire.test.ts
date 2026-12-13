import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withTenantContext } from "@hypercrawl/db";
import { ScheduleStore } from "./schedules.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

const T0 = new Date("2026-06-01T00:00:00Z"), FIRE = new Date("2026-06-01T01:00:00Z");
const input = { cron: "0 * * * *", runKind: "crawl", runInput: { url: "https://example.test" } };
let env: RuntimeTestEnv, store: ScheduleStore;
describe.skipIf(!hasContainerRuntime())("atomic schedule firing", () => {
  beforeAll(async () => { env = await startRuntimeTestDb(); store = new ScheduleStore(env.db); }, 180_000);
  beforeEach(async () => {
    await env.admin.query("DELETE FROM hypercrawl.runs; DELETE FROM hypercrawl.schedules; UPDATE hypercrawl.tenants SET deleted_at=NULL");
  });
  afterAll(async () => stopRuntimeTestDb(env));

  it("excludes disabled, future and deleted-tenant schedules from scan and firing", async () => {
    const live = await store.create("A", input, T0);
    await store.create("A", { ...input, enabled: false }, T0);
    await store.create("A", input, FIRE);
    await store.create("B", input, T0);
    await env.admin.query("UPDATE hypercrawl.tenants SET deleted_at=now() WHERE id='B'");
    expect((await store.due(FIRE)).map((row) => row.id)).toEqual([live.id]);
    expect(await store.fireDue(FIRE)).toBe(1);
    expect((await env.admin.query("SELECT tenant_id,kind,input FROM hypercrawl.runs")).rows)
      .toEqual([{ tenant_id: "A", kind: "crawl", input: input.runInput }]);
    expect(await store.get("A", live.id)).toMatchObject({ lastRunAt: FIRE, nextRunAt: new Date("2026-06-01T02:00:00Z") });
    expect(await store.fireDue(FIRE)).toBe(0);
  });

  it("enqueues each occurrence once across peers and honors the firing limit", async () => {
    await Promise.all(Array.from({ length: 4 }, () => store.create("A", input, T0)));
    expect((await store.due(FIRE, 2))).toHaveLength(2);
    const counts = await Promise.all(Array.from({ length: 8 }, () => store.fireDue(FIRE, 1)));
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(4);
    expect((await env.admin.query("SELECT count(*)::int AS count FROM hypercrawl.runs")).rows).toEqual([{ count: 4 }]);
    expect(await store.due(FIRE)).toEqual([]);
  });

  it("skips a tenant held for deletion and a schedule held by another worker", async () => {
    const a = await store.create("A", input, T0), b = await store.create("B", input, T0);
    await env.admin.query("BEGIN; UPDATE hypercrawl.tenants SET deleted_at=now() WHERE id='A'");
    try { expect(await store.fireDue(FIRE)).toBe(1); }
    finally { await env.admin.query("ROLLBACK"); }
    expect(await store.get("A", a.id)).toMatchObject({ lastRunAt: null });
    expect(await store.get("B", b.id)).toMatchObject({ lastRunAt: FIRE });
    await env.admin.query("BEGIN");
    await env.admin.query("SELECT id FROM hypercrawl.schedules WHERE id=$1 FOR UPDATE", [a.id]);
    try { expect(await store.fireDue(FIRE)).toBe(0); }
    finally { await env.admin.query("ROLLBACK"); }
    expect(await store.fireDue(FIRE)).toBe(1);
  });

  it("rolls back earlier runs and rearms when a later run insert fails", async () => {
    const first = await store.create("A", input, T0);
    await env.admin.query("UPDATE hypercrawl.schedules SET next_run_at=$1 WHERE id=$2", [new Date(FIRE.getTime() - 1), first.id]);
    const broken = await store.create("B", { ...input, runKind: "reject" }, T0);
    await env.admin.query("ALTER TABLE hypercrawl.runs ADD CONSTRAINT fixture_kind CHECK (kind <> 'reject')");
    try {
      await expect(store.fireDue(FIRE)).rejects.toThrow();
      expect((await env.admin.query("SELECT count(*)::int AS count FROM hypercrawl.runs")).rows).toEqual([{ count: 0 }]);
      expect(await store.get("A", first.id)).toMatchObject({ lastRunAt: null, nextRunAt: new Date(FIRE.getTime() - 1) });
      expect(await store.get("B", broken.id)).toMatchObject({ lastRunAt: null, nextRunAt: FIRE });
    } finally { await env.admin.query("ALTER TABLE hypercrawl.runs DROP CONSTRAINT fixture_kind"); }
  });

  it("uses app RLS for both due scans and atomic firing", async () => {
    await store.create("A", input, T0); await store.create("B", input, T0);
    await withTenantContext("A", async (tx) => {
      const scoped = new ScheduleStore(tx);
      expect((await scoped.due(FIRE)).map((row) => row.tenantId)).toEqual(["A"]);
      expect(await scoped.fireDue(FIRE)).toBe(1);
    });
    expect((await env.admin.query("SELECT tenant_id FROM hypercrawl.runs")).rows).toEqual([{ tenant_id: "A" }]);
    expect((await store.due(FIRE)).map((row) => row.tenantId)).toEqual(["B"]);
  });

  it("uses the PostgreSQL clock when no test instant is supplied", async () => {
    const row = await store.create("A", input, T0);
    const before = (await env.admin.query<{ at: Date }>("SELECT clock_timestamp() AS at")).rows[0]!.at;
    expect(await store.fireDue()).toBe(1);
    const fired = (await store.get("A", row.id))!;
    expect(fired.lastRunAt!.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(fired.nextRunAt.getTime()).toBeGreaterThan(fired.lastRunAt!.getTime());
  });

  it("rejects invalid clocks and firing limits before mutation", async () => {
    await store.create("A", input, T0);
    for (const method of ["due", "fireDue"] as const) {
      await expect(store[method](new Date(NaN))).rejects.toThrow(/clock/);
      for (const limit of [0, -1, 0.5, Infinity, 2_147_483_648])
        await expect(store[method](FIRE, limit)).rejects.toThrow(/limit/);
    }
    expect((await env.admin.query("SELECT count(*)::int AS count FROM hypercrawl.runs")).rows).toEqual([{ count: 0 }]);
  });
});
