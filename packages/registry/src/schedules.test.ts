import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { withTenantContext } from "@hypercrawl/db";
import { ScheduleStore } from "./schedules.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

const RUN = hasContainerRuntime();
const T0 = new Date("2026-06-01T00:00:00Z");
const FIRE = new Date("2026-06-01T01:00:00Z");
const input = { cron: "0 * * * *", runKind: "crawl", runInput: { url: "https://example.com" } };
let env: RuntimeTestEnv | undefined;
let store: ScheduleStore;
if (RUN) beforeAll(async () => {
  env = await startRuntimeTestDb(["A", "B"]);
  store = new ScheduleStore(env.db);
}, 180_000);
if (RUN) beforeEach(async () => {
  await env!.admin.query("DELETE FROM hypercrawl.schedules");
  await env!.admin.query("UPDATE hypercrawl.tenants SET deleted_at=NULL");
});
if (RUN) afterAll(async () => stopRuntimeTestDb(env));

describe.skipIf(!RUN)("ScheduleStore tenant-scoped CRUD", () => {
  it("uses the service role through a restricted runtime login", async () => {
    expect((await env!.db.execute(sql`SELECT current_user AS role, session_user <> current_user AS assumed,
      (SELECT rolsuper FROM pg_roles WHERE rolname=session_user) AS superuser,
      (SELECT rolbypassrls FROM pg_roles WHERE rolname=session_user) AS bypass`)).rows)
      .toEqual([{ role: "hypercrawl_service", assumed: true, superuser: false, bypass: false }]);
  });

  it("computes the first strict occurrence and preserves run input", async () => {
    const row = await store.create("A", input, T0);
    expect(row).toMatchObject({ tenantId: "A", enabled: true, timezone: "UTC", runKind: "crawl", runInput: input.runInput });
    expect(row.nextRunAt).toEqual(FIRE);
    expect(await store.get("A", row.id)).toEqual(row);
  });

  it.each([
    { ...input, cron: "bogus" },
    { ...input, timezone: "invalid/timezone" },
    { ...input, runKind: " " },
    { ...input, enabled: "false" as unknown as boolean },
    { ...input, runInput: [] as unknown as Record<string, unknown> },
    { ...input, runInput: null as unknown as Record<string, unknown> },
  ])("rejects invalid settings before storing %j", async (settings) => {
    await expect(store.create("A", settings, T0)).rejects.toThrow();
    expect(await store.list("A")).toEqual([]);
  });

  it.each(["", "   ", "missing"])("rejects unavailable tenant %j", async (tenant) => {
    await expect(store.create(tenant, input, T0)).rejects.toThrow(/tenant/);
    expect(await store.list("A")).toEqual([]);
  });

  it("keeps reads scoped through the service client and honors the list limit", async () => {
    const a = await store.create("A", input, T0);
    const b = await store.create("B", input, T0);
    expect(await store.get("B", a.id)).toBeNull();
    expect((await store.list("A")).map((row) => row.id)).toEqual([a.id]);
    expect((await store.list("B", 1)).map((row) => row.id)).toEqual([b.id]);
  });

  it.each([0, -1, 1.5, NaN, Infinity])("rejects an invalid list limit %j", async (limit) => {
    await expect(store.list("A", limit)).rejects.toThrow(/positive integer/);
  });

  it("changes only the requested tenant's enabled state", async () => {
    const a = await store.create("A", input, T0);
    await store.setEnabled("B", a.id, false);
    expect((await store.get("A", a.id))!.enabled).toBe(true);
    await store.setEnabled("A", a.id, false);
    expect((await store.get("A", a.id))!.enabled).toBe(false);
  });

  it("deletes only the requested tenant's schedule", async () => {
    const a = await store.create("A", input, T0);
    expect(await store.delete("B", a.id)).toBe(0);
    expect(await store.get("A", a.id)).not.toBeNull();
    expect(await store.delete("A", a.id)).toBe(1);
    expect(await store.get("A", a.id)).toBeNull();
    expect(await store.delete("A", a.id)).toBe(0);
  });

  it("deletes through the app role only inside its own tenant", async () => {
    const a = await store.create("A", input, T0);
    expect(await withTenantContext("B", (tx) => new ScheduleStore(tx).delete("B", a.id))).toBe(0);
    expect(await withTenantContext("A", (tx) => new ScheduleStore(tx).delete("A", a.id))).toBe(1);
  });

  it("rejects coerced enabled values without changing a schedule", async () => {
    const a = await store.create("A", input, T0);
    for (const value of ["false", "true", 0, 1, null, undefined])
      await expect(store.setEnabled("A", a.id, value as unknown as boolean)).rejects.toThrow(/boolean/);
    expect((await store.get("A", a.id))!.enabled).toBe(true);
  });

  it("requires tenant and row ID when advancing and rearms the own schedule", async () => {
    const a = await store.create("A", input, T0);
    await store.advance("B", a.id, FIRE);
    expect(await store.get("A", a.id)).toEqual(a);
    await store.advance("A", a.id, FIRE);
    expect(await store.get("A", a.id)).toMatchObject({ lastRunAt: FIRE, nextRunAt: new Date("2026-06-01T02:00:00Z") });
    await expect(store.advance("A", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", FIRE)).resolves.toBeUndefined();
  });

  it("rolls an invalid rearm back without changing either timestamp", async () => {
    const a = await store.create("A", input, T0);
    await expect(store.advance("A", a.id, new Date(NaN))).rejects.toThrow();
    expect(await store.get("A", a.id)).toEqual(a);
  });

  it("uses the production app transaction and refuses an injected foreign scope", async () => {
    const a = await withTenantContext("A", (tx) => new ScheduleStore(tx).create("A", input, T0));
    expect(await withTenantContext("B", (tx) => new ScheduleStore(tx).get("A", a.id))).toBeNull();
    await expect(withTenantContext("B", (tx) => new ScheduleStore(tx).setEnabled("A", a.id, false)))
      .rejects.toThrow(/unavailable/);
    await expect(withTenantContext("B", (tx) => new ScheduleStore(tx).advance("A", a.id, FIRE)))
      .rejects.toThrow(/unavailable/);
    expect(await store.get("A", a.id)).toEqual(a);
  });

  it("captures validated settings before waiting for the tenant lock", async () => {
    const settings = { ...input, enabled: true, runInput: { url: "https://example.com" } };
    await env!.admin.query("BEGIN; UPDATE hypercrawl.tenants SET id=id WHERE id='A'");
    const created = store.create("A", settings, T0);
    try {
      let observed = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        await env!.admin.query("SELECT pg_stat_clear_snapshot()");
        const result = await env!.admin.query("SELECT count(*)::int AS count FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'", [new URL(env!.runtimeUri).username]);
        if (result.rows[0].count > 0) { observed = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(observed).toBe(true);
      settings.cron = "0 0 * * *"; settings.runKind = " "; settings.enabled = false;
      settings.runInput.url = "https://changed.test";
    } finally { await env!.admin.query("COMMIT"); }
    expect(await created).toMatchObject({ cron: input.cron, runKind: input.runKind,
      enabled: true, nextRunAt: FIRE, runInput: input.runInput });
  });

  it("captures the rearm instant before waiting for the schedule lock", async () => {
    const row = await store.create("A", input, T0);
    const requested = new Date(FIRE.getTime());
    await env!.admin.query("BEGIN");
    await env!.admin.query("SELECT id FROM hypercrawl.schedules WHERE tenant_id='A' AND id=$1 FOR UPDATE", [row.id]);
    const advancing = store.advance("A", row.id, requested);
    try {
      let observed = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        await env!.admin.query("SELECT pg_stat_clear_snapshot()");
        const result = await env!.admin.query("SELECT count(*)::int AS count FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'", [new URL(env!.runtimeUri).username]);
        if (result.rows[0].count > 0) { observed = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(observed).toBe(true);
      requested.setUTCFullYear(2030);
    } finally { await env!.admin.query("COMMIT"); await advancing; }
    expect(await store.get("A", row.id)).toMatchObject({ lastRunAt: FIRE,
      nextRunAt: new Date("2026-06-01T02:00:00Z") });
  });

  it("validates the rearm instant even when the schedule is absent", async () => {
    for (const value of [new Date(NaN), null, "2026-06-01"])
      await expect(store.advance("A", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", value as Date))
        .rejects.toThrow(/valid date/);
  });

  it("hides retained schedules and rejects writes after soft deletion", async () => {
    const a = await store.create("A", input, T0);
    await env!.admin.query("UPDATE hypercrawl.tenants SET deleted_at=now() WHERE id='A'");
    expect(await store.get("A", a.id)).toBeNull();
    expect(await store.list("A")).toEqual([]);
    await expect(store.create("A", input, T0)).rejects.toThrow(/unavailable/);
    await expect(store.setEnabled("A", a.id, false)).rejects.toThrow(/unavailable/);
    await expect(store.advance("A", a.id, FIRE)).rejects.toThrow(/unavailable/);
    expect((await env!.admin.query("SELECT enabled,last_run_at,next_run_at FROM hypercrawl.schedules WHERE tenant_id='A' AND id=$1", [a.id])).rows)
      .toEqual([{ enabled: true, last_run_at: null, next_run_at: FIRE }]);
  });
});
