import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { withTenantContext } from "@hypercrawl/db";
import { RunStore } from "./runs.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

describe.skipIf(!hasContainerRuntime())("RunStore restricted queue", () => {
  let env: RuntimeTestEnv, store: RunStore;
  const t0 = new Date("2026-06-01T00:00:00Z");
  beforeAll(async () => { env = await startRuntimeTestDb(); store = new RunStore(env.db); }, 180_000);
  beforeEach(async () => {
    await env.admin.query("DELETE FROM hypercrawl.runs; UPDATE hypercrawl.tenants SET deleted_at=NULL");
  });
  afterAll(async () => { await stopRuntimeTestDb(env); });

  it("enqueues lazily with queue defaults, oldest first, and scoped reads", async () => {
    const run = await store.enqueue("A", "crawl", { url: "https://example.test" });
    await env.admin.query("UPDATE hypercrawl.runs SET created_at='2020-01-01' WHERE id=$1", [run.id]);
    const second = await store.enqueue("B", "crawl");
    expect(run).toMatchObject({ status: "queued", attempt: 0, startedAt: null, claimToken: null, input: { url: "https://example.test" } });
    expect((await store.claimNext(t0, 1000))?.id).toBe(run.id);
    expect(await store.get("B", run.id)).toBeNull();
    expect((await store.list("A", { status: "running", limit: 1 })).map((row) => row.id)).toEqual([run.id]);
    expect((await store.list("B")).map((row) => row.id)).toEqual([second.id]);
  });

  it("claims each queued row once across concurrent workers", async () => {
    const runs = await Promise.all([store.enqueue("A", "crawl"), store.enqueue("B", "crawl"), store.enqueue("A", "crawl")]);
    const claimed = await Promise.all(Array.from({ length: 6 }, () => store.claimNext()));
    const rows = claimed.filter((row) => row !== null);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((row) => row.id))).toEqual(new Set(runs.map((row) => row.id)));
    expect(rows.every((row) => row.attempt === 1 && row.claimToken && row.claimExpiresAt)).toBe(true);
    expect(await store.claimNext()).toBeNull();
  });

  it("skips a locked run while claiming another run of the same tenant", async () => {
    const first = await store.enqueue("A", "crawl"), second = await store.enqueue("A", "crawl");
    await env.admin.query("BEGIN");
    try {
      await env.admin.query("SELECT id FROM hypercrawl.runs WHERE id=$1 FOR UPDATE", [first.id]);
      expect((await store.claimNext())?.id).toBe(second.id);
    } finally { await env.admin.query("ROLLBACK"); }
  });

  it("ignores queued and expired runs of deleted tenants and blocks new enqueue", async () => {
    const old = await store.enqueue("A", "crawl");
    await store.claimNext(t0, 1000);
    await store.enqueue("A", "crawl");
    await env.admin.query("UPDATE hypercrawl.tenants SET deleted_at=now() WHERE id='A'");
    const live = await store.enqueue("B", "crawl");
    expect((await store.claimNext(new Date(t0.getTime() + 2000)))?.id).toBe(live.id);
    expect(await store.claimNext(new Date(t0.getTime() + 2000))).toBeNull();
    await expect(store.enqueue("A", "crawl")).rejects.toThrow("unavailable");
    expect(await store.get("A", old.id)).toBeNull();
    expect((await env.admin.query("SELECT attempt FROM hypercrawl.runs WHERE id=$1", [old.id])).rows[0].attempt).toBe(1);
  });

  it("skips a tenant held for deletion before taking its run lock", async () => {
    await store.enqueue("A", "crawl");
    const live = await store.enqueue("B", "crawl");
    await env.admin.query("BEGIN; UPDATE hypercrawl.tenants SET deleted_at=now() WHERE id='A'");
    try { expect((await store.claimNext())?.id).toBe(live.id); }
    finally { await env.admin.query("ROLLBACK"); }
  });

  it("fences an expired but unreclaimed token at the expiry boundary", async () => {
    const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0, 1000);
    const expiry = new Date(t0.getTime() + 1000);
    expect(await store.renewClaim(run.id, claimed!.claimToken!, expiry)).toBe(false);
    await store.requeue(run.id, claimed!.claimToken!, 7, expiry);
    expect(await store.get("A", run.id)).toMatchObject({ status: "running", costUsd: 0, claimToken: claimed!.claimToken, claimExpiresAt: expiry });
    const current = await store.claimNext(expiry, 1000);
    expect(current).toMatchObject({ id: run.id, attempt: 2 });
    expect(current?.claimToken).not.toBe(claimed?.claimToken);
    expect(await store.renewClaim(run.id, claimed!.claimToken!, expiry)).toBe(false);
    await store.requeue(run.id, claimed!.claimToken!, 9, expiry);
    expect((await store.get("A", run.id))?.costUsd).toBe(0);
  });

  it("renews and requeues live claims while accumulating cost and attempts", async () => {
    const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0, 1000);
    const now = new Date(t0.getTime() + 900);
    expect(await store.renewClaim(run.id, claimed!.claimToken!, now, 2000)).toBe(true);
    expect(await store.claimNext(new Date(t0.getTime() + 1500))).toBeNull();
    await store.requeue(run.id, claimed!.claimToken!, 0.25, now);
    expect(await store.get("A", run.id)).toMatchObject({ status: "queued", claimToken: null, claimExpiresAt: null, startedAt: null, costUsd: 0.25 });
    expect(await store.claimNext(now)).toMatchObject({ id: run.id, attempt: 2 });
  });

  it("blocks writes for deleted tenants and app-role access to foreign rows", async () => {
    const run = await store.enqueue("B", "crawl"), claimed = await store.claimNext(t0);
    await withTenantContext("A", async (tx) => {
      const app = new RunStore(tx);
      expect(await app.get("B", run.id)).toBeNull();
      expect(await app.list("B")).toEqual([]);
      expect(await app.renewClaim(run.id, claimed!.claimToken!, t0)).toBe(false);
      await app.requeue(run.id, claimed!.claimToken!, 3, t0);
      await expect(app.enqueue("B", "crawl")).rejects.toThrow("unavailable");
      expect((await app.enqueue("A", "crawl")).tenantId).toBe("A");
    });
    await env.admin.query("UPDATE hypercrawl.tenants SET deleted_at=now() WHERE id='B'");
    expect(await store.renewClaim(run.id, claimed!.claimToken!, t0)).toBe(false);
    await store.requeue(run.id, claimed!.claimToken!, 3, t0);
    expect(await store.get("B", run.id)).toBeNull();
    expect((await env.admin.query('SELECT status,cost_usd AS "costUsd" FROM hypercrawl.runs WHERE id=$1', [run.id])).rows[0])
      .toMatchObject({ status: "running", costUsd: 0 });
  });

  it("checks the database clock after waiting for a run lock", async () => {
    const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext();
    await env.admin.query("BEGIN; SET LOCAL statement_timeout='5s'");
    await env.admin.query("UPDATE hypercrawl.runs SET claim_expires_at=clock_timestamp()+interval '150 milliseconds' WHERE id=$1", [run.id]);
    const pending = store.renewClaim(run.id, claimed!.claimToken!);
    try { await env.admin.query("SELECT pg_sleep(0.25)"); }
    finally { await env.admin.query("COMMIT"); }
    expect(await pending).toBe(false);
  });

  it("checks the database clock after waiting for a pool connection", async () => {
    const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext();
    await env.admin.query("UPDATE hypercrawl.runs SET claim_expires_at=clock_timestamp()+interval '150 milliseconds' WHERE id=$1", [run.id]);
    const pool = new Pool({ connectionString: env.runtimeUri, options: "-c role=hypercrawl_service", max: 1 });
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const db = drizzle({ client: pool }) as unknown as typeof env.db;
    const held = await pool.connect();
    const pending = new RunStore(db).renewClaim(run.id, claimed!.claimToken!);
    try { await env.admin.query("SELECT pg_sleep(0.25)"); }
    finally { held.release(); }
    try { expect(await pending).toBe(false); } finally { await pool.end(); }
  });

  it("rejects malformed lease, clock and cost inputs before writes", async () => {
    const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0);
    for (const lease of [0, -1, NaN, Infinity, 0.5]) await expect(store.claimNext(t0, lease)).rejects.toThrow("lease");
    await expect(store.renewClaim(run.id, claimed!.claimToken!, new Date(NaN))).rejects.toThrow("clock");
    for (const cost of [NaN, Infinity, -1]) await expect(store.requeue(run.id, claimed!.claimToken!, cost, t0)).rejects.toThrow("cost");
    expect((await store.get("A", run.id))?.costUsd).toBe(0);
  });
});
