import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withTenantContext, type Db } from "@hypercrawl/db";
import { DatasetRetention, DATASET_RETENTION_INTERVAL_MS, DatasetStore, PAGE_SCRAPE_TTL_MS } from "./datasets.js";
import { RunStore } from "./runs.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

const RUN = hasContainerRuntime();
let env: RuntimeTestEnv;
let store: DatasetStore;
const scrape = (rows: Record<string, unknown>[] = [{ name: "Ada Example" }, { name: "Bo Sample" }]) => ({
  name: "Example leads", sourceUrl: "https://example.com/list", title: "Example list", kind: "cards", rows,
});
async function app<T>(tenant: string, fn: (scoped: DatasetStore) => Promise<T>): Promise<T> {
  return withTenantContext(tenant, (tx) => fn(new DatasetStore(tx as Db)));
}
async function expire(datasetId: string): Promise<void> {
  await env.admin.query("UPDATE hypercrawl.datasets SET expires_at = now() - interval '1 minute' WHERE id = $1", [datasetId]);
}

if (RUN) beforeAll(async () => {
  env = await startRuntimeTestDb(["A", "B"]);
  store = new DatasetStore(env.db);
}, 180_000);
if (RUN) afterAll(async () => { await stopRuntimeTestDb(env); });

describe.skipIf(!RUN)("page-scrape datasets", () => {
  it("saves rows as a readable dataset that expires 72 hours after creation", async () => {
    expect(PAGE_SCRAPE_TTL_MS).toBe(72 * 60 * 60 * 1000);
    const ds = await app("A", (scoped) => scoped.createPageScrape("A", scrape()));
    expect(ds.itemCount).toBe(2);
    expect(ds.expiresAt!.getTime() - ds.createdAt.getTime()).toBe(PAGE_SCRAPE_TTL_MS);
    expect(await app("A", (scoped) => scoped.items("A", ds.id, {}))).toEqual([
      { seq: 1, data: { name: "Ada Example" } }, { seq: 2, data: { name: "Bo Sample" } },
    ]);
    const run = await new RunStore(env.db).get("A", ds.runId);
    expect(run).toMatchObject({ kind: "page_scrape", status: "succeeded", datasetId: ds.id,
      input: { sourceUrl: "https://example.com/list", title: "Example list", kind: "cards" } });
  });

  it("never lets tenant B read tenant A's page scrape", async () => {
    const ds = await app("A", (scoped) => scoped.createPageScrape("A", scrape()));
    expect(await app("B", (scoped) => scoped.get("B", ds.id))).toBeNull();
    expect(await app("B", (scoped) => scoped.get("A", ds.id))).toBeNull();
    expect(await app("B", (scoped) => scoped.items("A", ds.id, {}))).toEqual([]);
    expect(await store.get("B", ds.id)).toBeNull();
    expect(await new RunStore(env.db).get("B", ds.runId)).toBeNull();
  });

  it("treats an expired dataset as gone before the purge runs", async () => {
    const ds = await store.createPageScrape("A", scrape());
    await expire(ds.id);
    expect(await store.get("A", ds.id)).toBeNull();
    expect(await store.items("A", ds.id, {})).toEqual([]);
    const runs = new RunStore(env.db);
    expect(await runs.get("A", ds.runId)).toBeNull();
    expect((await runs.list("A")).map((run) => run.id)).not.toContain(ds.runId);
  });

  it("purges only expired rows, across tenants, and leaves fresh ones", async () => {
    const oldA = await store.createPageScrape("A", scrape());
    const oldB = await store.createPageScrape("B", scrape());
    const freshA = await store.createPageScrape("A", scrape());
    const freshB = await store.createPageScrape("B", scrape());
    await expire(oldA.id);
    await expire(oldB.id);
    expect(await store.purgeExpired()).toBeGreaterThanOrEqual(2);
    const left = (await env.admin.query<{ id: string }>("SELECT id FROM hypercrawl.datasets")).rows.map((row) => row.id);
    expect(left).toEqual(expect.arrayContaining([freshA.id, freshB.id]));
    expect(left).not.toContain(oldA.id);
    expect(left).not.toContain(oldB.id);
    const items = await env.admin.query("SELECT 1 FROM hypercrawl.dataset_items WHERE dataset_id = ANY($1)", [[oldA.id, oldB.id]]);
    const runs = await env.admin.query("SELECT 1 FROM hypercrawl.runs WHERE id = ANY($1)", [[oldA.runId, oldB.runId]]);
    expect(items.rowCount).toBe(0);
    expect(runs.rowCount).toBe(0);
    expect(await store.items("B", freshB.id, {})).toHaveLength(2);
    expect(await store.purgeExpired()).toBe(0);
  });

  it("rejects an inactive tenant and non-array rows", async () => {
    await expect(store.createPageScrape("missing", scrape())).rejects.toThrow(/tenant is not active/);
    await expect(store.createPageScrape("A", { ...scrape(), rows: "x" as never })).rejects.toThrow(/array/);
  });
});

describe("DatasetRetention", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("purges at startup and then every hour, logging the count", async () => {
    vi.useFakeTimers();
    expect(DATASET_RETENTION_INTERVAL_MS).toBe(60 * 60 * 1000);
    const purgeExpired = vi.fn(async () => 3);
    const log = vi.fn();
    const retention = new DatasetRetention({ store: { purgeExpired }, log });
    retention.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(purgeExpired).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("HyperCrawl retention: deleted 3 expired page-scrape datasets");
    await vi.advanceTimersByTimeAsync(DATASET_RETENTION_INTERVAL_MS);
    expect(purgeExpired).toHaveBeenCalledTimes(2);
    await retention.stopAndWait();
    await vi.advanceTimersByTimeAsync(DATASET_RETENTION_INTERVAL_MS * 3);
    expect(purgeExpired).toHaveBeenCalledTimes(2);
  });

  it("reports a failed sweep and keeps running", async () => {
    vi.useFakeTimers();
    const purgeExpired = vi.fn().mockRejectedValueOnce(new Error("db down")).mockResolvedValue(0);
    const onError = vi.fn();
    const retention = new DatasetRetention({ store: { purgeExpired }, onError, log: () => {} });
    retention.start(1000);
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "db down" }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(purgeExpired).toHaveBeenCalledTimes(2);
    retention.stop();
  });

  it.each([0, -1, 1.5])("refuses interval %s", (ms) => {
    expect(() => new DatasetRetention({ store: { purgeExpired: async () => 0 } }).start(ms)).toThrow(/interval/);
  });
});
