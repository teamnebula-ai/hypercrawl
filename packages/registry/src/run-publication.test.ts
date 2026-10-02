import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withTenantContext } from "@hypercrawl/db";
import { RunStore } from "./runs.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

describe.skipIf(!hasContainerRuntime())("RunStore terminal failure and outbox", () => {
  let env: RuntimeTestEnv, store: RunStore;
  const t0 = new Date("2026-06-01T00:00:00Z");
  beforeAll(async () => { env = await startRuntimeTestDb(); store = new RunStore(env.db); }, 180_000);
  beforeEach(async () => {
    await env.admin.query("DELETE FROM hypercrawl.runs; DELETE FROM hypercrawl.webhooks; UPDATE hypercrawl.tenants SET deleted_at=NULL");
  });
  afterAll(async () => { await stopRuntimeTestDb(env); });
  async function hook(tenant: string, event = "run.failed", enabled = true) {
    return (await env.admin.query("INSERT INTO hypercrawl.webhooks(tenant_id,event,url,secret,enabled) VALUES($1,$2,'https://example.test','fixture',$3) RETURNING id", [tenant, event, enabled])).rows[0].id;
  }
  async function outbox() { return (await env.pool.query("SELECT tenant_id,webhook_id,run_id,status FROM hypercrawl.webhook_deliveries")).rows; }

  it("commits failure, cost and only enabled matching tenant subscriptions once", async () => {
    const subscribed = await hook("A");
    await hook("A", "run.failed", false); await hook("A", "run.succeeded"); await hook("B");
    const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0);
    const now = new Date(t0.getTime() + 1000);
    await store.fail(run.id, claimed!.claimToken!, "upstream failure", 0.5, now);
    expect(await store.get("A", run.id)).toMatchObject({ status: "failed", error: "upstream failure", costUsd: 0.5,
      claimToken: null, claimExpiresAt: null, finishedAt: now });
    expect(await outbox()).toEqual([{ tenant_id: "A", webhook_id: subscribed, run_id: run.id, status: "pending" }]);
    await store.fail(run.id, claimed!.claimToken!, "duplicate", 4, now);
    expect(await store.get("A", run.id)).toMatchObject({ error: "upstream failure", costUsd: 0.5 });
    expect(await outbox()).toHaveLength(1);
  });

  it("fences an expired but unreclaimed claim without terminal state or outbox", async () => {
    await hook("A");
    const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0, 1000);
    await store.fail(run.id, claimed!.claimToken!, "late failure", 3, new Date(t0.getTime() + 1000));
    expect(await store.get("A", run.id)).toMatchObject({ status: "running", error: null, finishedAt: null, costUsd: 0, claimToken: claimed!.claimToken });
    expect(await outbox()).toEqual([]);
  });

  it("rejects old tokens after reclaim and publishes only the current failure", async () => {
    await hook("A");
    const run = await store.enqueue("A", "crawl"), stale = await store.claimNext(t0, 1000);
    const now = new Date(t0.getTime() + 1000), current = await store.claimNext(now, 1000);
    await store.fail(run.id, stale!.claimToken!, "stale", 2, now);
    expect(await outbox()).toEqual([]);
    await store.fail(run.id, current!.claimToken!, "current", 0.2, now);
    expect(await store.get("A", run.id)).toMatchObject({ status: "failed", error: "current", costUsd: 0.2 });
    expect(await outbox()).toHaveLength(1);
  });

  it("blocks app-role foreign failures and deleted tenant failures", async () => {
    await hook("B");
    const run = await store.enqueue("B", "crawl"), claimed = await store.claimNext(t0);
    await withTenantContext("A", (tx) => new RunStore(tx).fail(run.id, claimed!.claimToken!, "foreign", 4, t0));
    await env.admin.query("UPDATE hypercrawl.tenants SET deleted_at=now() WHERE id='B'");
    await store.fail(run.id, claimed!.claimToken!, "deleted", 4, t0);
    expect(await store.get("B", run.id)).toBeNull();
    expect((await env.admin.query('SELECT status,error,cost_usd AS "costUsd" FROM hypercrawl.runs WHERE id=$1', [run.id])).rows[0])
      .toMatchObject({ status: "running", error: null, costUsd: 0 });
    expect(await outbox()).toEqual([]);
  });

  it("supports an own-tenant application transaction", async () => {
    const subscribed = await hook("A"), run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0);
    await withTenantContext("A", (tx) => new RunStore(tx).fail(run.id, claimed!.claimToken!, "own", 0, t0));
    expect((await store.get("A", run.id))?.status).toBe("failed");
    expect((await outbox())[0].webhook_id).toBe(subscribed);
  });

  it("rolls back terminal state, cost and the first outbox batch if the second batch fails", async () => {
    await env.admin.query("INSERT INTO hypercrawl.webhooks(tenant_id,event,url,secret) SELECT 'A','run.failed','https://example.test','fixture' FROM generate_series(1,1000)");
    await env.admin.query("INSERT INTO hypercrawl.webhooks(id,tenant_id,event,url,secret) VALUES ('ffffffff-ffff-ffff-ffff-ffffffffffff','A','run.failed','https://example.test','fixture')");
    const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0);
    await env.admin.query(`CREATE FUNCTION hypercrawl.reject_outbox() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN IF NEW.webhook_id='ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid
      THEN RAISE EXCEPTION 'fixture outbox failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_outbox BEFORE INSERT ON hypercrawl.webhook_deliveries
      FOR EACH ROW EXECUTE FUNCTION hypercrawl.reject_outbox()`);
    try {
      await expect(store.fail(run.id, claimed!.claimToken!, "failed", 8, t0)).rejects.toMatchObject({ cause: { message: "fixture outbox failure" } });
      expect(await store.get("A", run.id)).toMatchObject({ status: "running", error: null, finishedAt: null, costUsd: 0, claimToken: claimed!.claimToken });
      expect(await outbox()).toEqual([]);
    } finally { await env.admin.query("DROP TRIGGER reject_outbox ON hypercrawl.webhook_deliveries; DROP FUNCTION hypercrawl.reject_outbox()"); }
  });

  it("rejects invalid terminal cost before state changes", async () => {
    const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0);
    for (const cost of [NaN, Infinity, -1]) await expect(store.fail(run.id, claimed!.claimToken!, "bad", cost, t0)).rejects.toThrow("cost");
    expect((await store.get("A", run.id))?.status).toBe("running");
  });
});
