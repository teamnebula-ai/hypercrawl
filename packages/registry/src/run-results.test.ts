import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withTenantContext } from "@hypercrawl/db";
import { RunStore } from "./runs.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

describe.skipIf(!hasContainerRuntime())("RunStore atomic dataset publication", () => {
  let env: RuntimeTestEnv, store: RunStore;
  const t0 = new Date("2026-06-01T00:00:00Z");
  beforeAll(async () => { env = await startRuntimeTestDb(); store = new RunStore(env.db); }, 180_000);
  beforeEach(async () => {
    await env.admin.query("DELETE FROM hypercrawl.runs; DELETE FROM hypercrawl.webhooks; UPDATE hypercrawl.tenants SET deleted_at=NULL");
  });
  afterAll(async () => { await stopRuntimeTestDb(env); });
  async function seedDataset(tenant: string, runId: string, name = "unpublished") {
    return (await env.admin.query("INSERT INTO hypercrawl.datasets(tenant_id,run_id,name) VALUES($1,$2,$3) RETURNING id", [tenant, runId, name])).rows[0].id as string;
  }
  async function hook() { await env.admin.query("INSERT INTO hypercrawl.webhooks(tenant_id,event,url,secret) VALUES('A','run.succeeded','https://example.test','fixture')"); }
  async function state() {
    return { datasets: (await env.pool.query("SELECT id,name,item_count FROM hypercrawl.datasets ORDER BY id")).rows,
      items: (await env.pool.query("SELECT seq,data FROM hypercrawl.dataset_items ORDER BY seq")).rows,
      deliveries: (await env.pool.query("SELECT tenant_id,run_id FROM hypercrawl.webhook_deliveries")).rows };
  }
  async function waitBlocked(fragment: string) {
    for (let i = 0; i < 100; i++) {
      await env.admin.query("SELECT pg_stat_clear_snapshot()");
      const blocked = (await env.admin.query("SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename='runtime_test_login' AND wait_event_type='Lock' AND query LIKE $1) AS blocked", [`%${fragment}%`])).rows[0].blocked;
      if (blocked) return;
      await env.admin.query("SELECT pg_sleep(0.01)");
    }
    throw new Error("Runtime publication never reached the expected database wait");
  }

  it("snapshots name and all JSON items before an observed first-insert database wait", async () => {
    const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0);
    const item = { value: "original" }, input = { datasetName: "original", items: [item], costUsd: 0.2 };
    const clock = new Date(t0);
    await env.admin.query(`CREATE FUNCTION hypercrawl.block_result_insert() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN IF NEW.seq=1 THEN PERFORM pg_advisory_xact_lock(74147); END IF; RETURN NEW; END $$;
      CREATE TRIGGER block_result_insert BEFORE INSERT ON hypercrawl.dataset_items
      FOR EACH ROW EXECUTE FUNCTION hypercrawl.block_result_insert()`);
    await env.admin.query("BEGIN; SELECT pg_advisory_xact_lock(74147)");
    const pending = store.completeWithResults(run.id, claimed!.claimToken!, input, clock);
    let waitError: unknown;
    try {
      await waitBlocked("dataset_items");
      input.datasetName = "mutated"; item.value = "mutated"; input.items.push({ value: "late" }); input.costUsd = 8;
      clock.setTime(t0.getTime() + 60 * 60_000);
    } catch (error) { waitError = error; }
    finally { await env.admin.query("ROLLBACK"); }
    try {
      if (waitError) { await pending.catch(() => {}); throw waitError; }
      await pending;
      expect(await state()).toMatchObject({ datasets: [{ name: "original", item_count: 1 }], items: [{ seq: 1, data: { value: "original" } }] });
      expect((await store.get("A", run.id))?.costUsd).toBe(0.2);
    } finally { await env.admin.query("DROP TRIGGER block_result_insert ON hypercrawl.dataset_items; DROP FUNCTION hypercrawl.block_result_insert()"); }
  });

  it("captures the completion dataset id before an observed tenant-lock wait", async () => {
    const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0), other = await store.enqueue("A", "crawl");
    const owned = await seedDataset("A", run.id), wrong = await seedDataset("A", other.id);
    const input = { datasetId: owned };
    await env.admin.query("BEGIN; SELECT id FROM hypercrawl.tenants WHERE id='A' FOR UPDATE");
    const pending = store.complete(run.id, claimed!.claimToken!, input, t0);
    let waitError: unknown;
    try { await waitBlocked("tenants"); input.datasetId = wrong; }
    catch (error) { waitError = error; }
    finally { await env.admin.query("ROLLBACK"); }
    if (waitError) { await pending.catch(() => {}); throw waitError; }
    await pending;
    expect(await store.get("A", run.id)).toMatchObject({ status: "succeeded", datasetId: owned });
  });

  it("publishes ordered batches including JSON null with the pointer, cost and outbox", async () => {
    await hook(); const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0);
    const items = Array.from({ length: 1001 }, (_, index) => index === 1000 ? null : { index });
    await store.completeWithResults(run.id, claimed!.claimToken!, { datasetName: "result", items, costUsd: 0.7 }, t0);
    const result = await state(), finished = await store.get("A", run.id);
    expect(result.datasets).toEqual([{ id: finished!.datasetId, name: "result", item_count: 1001 }]);
    expect(result.items).toEqual(items.map((data, index) => ({ seq: index + 1, data })));
    expect(result.deliveries).toEqual([{ tenant_id: "A", run_id: run.id }]);
    expect(finished).toMatchObject({ status: "succeeded", costUsd: 0.7, claimToken: null, claimExpiresAt: null, finishedAt: t0 });
  });

  it("reuses an unpublished owned dataset and replaces its items", async () => {
    const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0);
    const dataset = await seedDataset("A", run.id);
    await env.admin.query("INSERT INTO hypercrawl.dataset_items(tenant_id,dataset_id,seq,data) VALUES('A',$1,1,'{\"old\":true}')", [dataset]);
    expect((await store.get("A", run.id))?.datasetId).toBeNull();
    await store.completeWithResults(run.id, claimed!.claimToken!, { datasetName: "published", items: [{ fresh: true }] }, t0);
    expect(await state()).toMatchObject({ datasets: [{ id: dataset, name: "published", item_count: 1 }], items: [{ seq: 1, data: { fresh: true } }] });
    expect((await store.get("A", run.id))?.datasetId).toBe(dataset);
  });

  it("complete rejects other-run datasets within the same tenant and foreign datasets", async () => {
    const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0);
    const otherA = await store.enqueue("A", "crawl"), otherB = await store.enqueue("B", "crawl");
    const wrongA = await seedDataset("A", otherA.id), wrongB = await seedDataset("B", otherB.id);
    for (const datasetId of [wrongA, wrongB]) {
      await expect(store.complete(run.id, claimed!.claimToken!, { datasetId, costUsd: 8 }, t0)).rejects.toThrow("claimed run");
      expect(await store.get("A", run.id)).toMatchObject({ status: "running", datasetId: null, costUsd: 0 });
    }
    const owned = await seedDataset("A", run.id);
    await store.complete(run.id, claimed!.claimToken!, { datasetId: owned, costUsd: 0.2 }, t0);
    expect(await store.get("A", run.id)).toMatchObject({ status: "succeeded", datasetId: owned, costUsd: 0.2 });
  });

  it("fences expired unreclaimed publication through both result APIs", async () => {
    await hook(); const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0, 1000);
    const owned = await seedDataset("A", run.id), now = new Date(t0.getTime() + 1000);
    await store.completeWithResults(run.id, claimed!.claimToken!, { datasetName: "late", items: [1], costUsd: 3 }, now);
    await store.complete(run.id, claimed!.claimToken!, { datasetId: owned, costUsd: 3 }, now);
    expect(await state()).toEqual({ datasets: [{ id: owned, name: "unpublished", item_count: 0 }], items: [], deliveries: [] });
    expect(await store.get("A", run.id)).toMatchObject({ status: "running", datasetId: null, costUsd: 0, claimToken: claimed!.claimToken });
  });

  it("prevents stale reclaimed workers from replacing the current dataset", async () => {
    const run = await store.enqueue("A", "crawl"), stale = await store.claimNext(t0, 1000);
    const now = new Date(t0.getTime() + 1000), current = await store.claimNext(now, 1000);
    await store.completeWithResults(run.id, current!.claimToken!, { datasetName: "current", items: [{ current: true }] }, now);
    await store.completeWithResults(run.id, stale!.claimToken!, { datasetName: "stale", items: [{ stale: true }], costUsd: 7 }, now);
    expect(await state()).toMatchObject({ datasets: [{ name: "current", item_count: 1 }], items: [{ seq: 1, data: { current: true } }] });
    expect((await store.get("A", run.id))?.costUsd).toBe(0);
  });

  it("blocks foreign app publication and deleted tenant publication", async () => {
    const run = await store.enqueue("B", "crawl"), claimed = await store.claimNext(t0);
    await withTenantContext("A", (tx) => new RunStore(tx).completeWithResults(run.id, claimed!.claimToken!, { datasetName: "foreign", items: [1] }, t0));
    await env.admin.query("UPDATE hypercrawl.tenants SET deleted_at=now() WHERE id='B'");
    await store.completeWithResults(run.id, claimed!.claimToken!, { datasetName: "deleted", items: [1] }, t0);
    expect(await state()).toEqual({ datasets: [], items: [], deliveries: [] });
  });

  it("rejects reciprocal-link corruption before replacing an existing dataset", async () => {
    const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0), other = await store.enqueue("A", "crawl");
    const owned = await seedDataset("A", run.id), otherDataset = await seedDataset("A", other.id);
    await env.admin.query("UPDATE hypercrawl.runs SET dataset_id=$1 WHERE id=$2", [otherDataset, run.id]);
    await expect(store.completeWithResults(run.id, claimed!.claimToken!, { datasetName: "bad", items: [1] }, t0)).rejects.toThrow("claimed run");
    await env.admin.query("UPDATE hypercrawl.runs SET dataset_id=NULL WHERE id=$1", [run.id]);
    await env.admin.query("UPDATE hypercrawl.runs SET dataset_id=$1 WHERE id=$2", [owned, other.id]);
    await expect(store.complete(run.id, claimed!.claimToken!, { datasetId: owned }, t0)).rejects.toThrow("another run");
    expect((await state()).items).toEqual([]);
    expect((await store.get("A", run.id))?.status).toBe("running");
  });

  it("rejects invalid JSON result items before writes", async () => {
    const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0);
    const items: unknown[] = [...Array.from({ length: 1000 }, (_, index) => ({ index })), undefined];
    await expect(store.completeWithResults(run.id, claimed!.claimToken!, { datasetName: "bad", items }, t0)).rejects.toThrow("JSON values");
    expect(await state()).toEqual({ datasets: [], items: [], deliveries: [] });
    expect(await store.get("A", run.id)).toMatchObject({ status: "running", datasetId: null, costUsd: 0 });
  });

  it("rolls back the first item batch on an actual PostgreSQL second-batch constraint failure", async () => {
    const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0);
    await env.admin.query("ALTER TABLE hypercrawl.dataset_items ADD CONSTRAINT fixture_second_batch CHECK (seq < 1001)");
    try {
      const items = Array.from({ length: 1001 }, (_, index) => ({ index }));
      await expect(store.completeWithResults(run.id, claimed!.claimToken!, { datasetName: "bad", items }, t0)).rejects.toMatchObject({ cause: { code: "23514", constraint: "fixture_second_batch" } });
      expect(await state()).toEqual({ datasets: [], items: [], deliveries: [] });
      expect(await store.get("A", run.id)).toMatchObject({ status: "running", datasetId: null, costUsd: 0 });
    } finally { await env.admin.query("ALTER TABLE hypercrawl.dataset_items DROP CONSTRAINT fixture_second_batch"); }
  });

  it("rejects blank names and item counts outside the stored int32 range before writes", async () => {
    const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0);
    for (const datasetName of ["", "   "]) await expect(store.completeWithResults(run.id, claimed!.claimToken!, { datasetName, items: [] }, t0)).rejects.toThrow("name");
    const items: unknown[] = []; items.length = 2_147_483_648;
    await expect(store.completeWithResults(run.id, claimed!.claimToken!, { datasetName: "too many", items }, t0)).rejects.toThrow("count");
    expect(await state()).toEqual({ datasets: [], items: [], deliveries: [] });
  });

  it("rolls back result publication when creating the outbox fails", async () => {
    await hook(); const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext(t0);
    await env.admin.query(`CREATE FUNCTION hypercrawl.reject_result_outbox() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'fixture result outbox failure'; END $$;
      CREATE TRIGGER reject_result_outbox BEFORE INSERT ON hypercrawl.webhook_deliveries
      FOR EACH ROW EXECUTE FUNCTION hypercrawl.reject_result_outbox()`);
    try {
      await expect(store.completeWithResults(run.id, claimed!.claimToken!, { datasetName: "bad", items: [1], costUsd: 3 }, t0)).rejects.toMatchObject({ cause: { message: "fixture result outbox failure" } });
      expect(await state()).toEqual({ datasets: [], items: [], deliveries: [] });
      expect(await store.get("A", run.id)).toMatchObject({ status: "running", datasetId: null, costUsd: 0 });
    } finally { await env.admin.query("DROP TRIGGER reject_result_outbox ON hypercrawl.webhook_deliveries; DROP FUNCTION hypercrawl.reject_result_outbox()"); }
  });

  it("rolls back items if the lease expires during a real PostgreSQL insert", async () => {
    await hook(); const run = await store.enqueue("A", "crawl"), claimed = await store.claimNext();
    const client = await env.pool.connect(), notices: string[] = [];
    const listener = (notice: { message?: string }) => { notices.push(notice.message ?? ""); };
    client.on("notice", listener); client.release();
    await env.admin.query(`CREATE FUNCTION hypercrawl.delay_results() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE NOTICE 'fixture result insert'; PERFORM pg_sleep(0.25); RETURN NEW; END $$;
      CREATE TRIGGER delay_results BEFORE INSERT ON hypercrawl.dataset_items
      FOR EACH ROW EXECUTE FUNCTION hypercrawl.delay_results()`);
    await env.admin.query("UPDATE hypercrawl.runs SET claim_expires_at=clock_timestamp()+interval '150 milliseconds' WHERE id=$1", [run.id]);
    try {
      await store.completeWithResults(run.id, claimed!.claimToken!, { datasetName: "late", items: [1], costUsd: 3 });
      expect(notices).toContain("fixture result insert");
      expect(await state()).toEqual({ datasets: [], items: [], deliveries: [] });
      expect(await store.get("A", run.id)).toMatchObject({ status: "running", datasetId: null, costUsd: 0 });
    } finally { client.off("notice", listener); await env.admin.query("DROP TRIGGER delay_results ON hypercrawl.dataset_items; DROP FUNCTION hypercrawl.delay_results()"); }
  });
});
