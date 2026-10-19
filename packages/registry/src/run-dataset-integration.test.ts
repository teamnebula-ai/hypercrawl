import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withTenantContext } from "@hypercrawl/db";
import { DatasetStore, RunStore } from "./index.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

describe.skipIf(!hasContainerRuntime())("RunStore and DatasetStore integration", () => {
  let env: RuntimeTestEnv, runs: RunStore, datasets: DatasetStore;
  const now = new Date("2026-06-01T00:00:00Z");
  beforeAll(async () => {
    env = await startRuntimeTestDb(); runs = new RunStore(env.db); datasets = new DatasetStore(env.db);
  }, 180_000);
  beforeEach(async () => { await env.admin.query("DELETE FROM hypercrawl.runs"); });
  afterAll(async () => { await stopRuntimeTestDb(env); });

  it("publishes a prefilled container for same-tenant app reads", async () => {
    const run = await runs.enqueue("A", "crawl"), claimed = await runs.claimNext(now);
    const dataset = await datasets.create("A", { name: "prepared", runId: run.id });
    await datasets.append("A", dataset.id, [null, { profile: "first" }]);
    expect((await runs.get("A", run.id))?.datasetId).toBeNull();
    await runs.complete(run.id, claimed!.claimToken!, { datasetId: dataset.id, costUsd: 0.3 }, now);
    expect(await runs.get("A", run.id)).toMatchObject({ status: "succeeded", datasetId: dataset.id, costUsd: 0.3 });
    await withTenantContext("A", async (tx) => {
      const reader = new DatasetStore(tx);
      expect(await reader.get("A", dataset.id)).toMatchObject({ runId: run.id, itemCount: 2 });
      expect(await reader.items("A", dataset.id, {})).toEqual([
        { seq: 1, data: null }, { seq: 2, data: { profile: "first" } },
      ]);
    });
    await withTenantContext("B", async (tx) => {
      expect(await new DatasetStore(tx).get("A", dataset.id)).toBeNull();
      expect(await new DatasetStore(tx).items("A", dataset.id, {})).toEqual([]);
    });
    expect(await datasets.get("B", dataset.id)).toBeNull();
  });

  it("reuses a DatasetStore container for atomic replacement publication", async () => {
    const run = await runs.enqueue("B", "crawl"), claimed = await runs.claimNext(now);
    const dataset = await datasets.create("B", { name: "draft", runId: run.id });
    await datasets.append("B", dataset.id, ["obsolete"]);
    await runs.completeWithResults(run.id, claimed!.claimToken!, {
      datasetName: "published", items: [null, { profile: "fresh" }],
    }, now);
    expect((await runs.get("B", run.id))?.datasetId).toBe(dataset.id);
    expect(await datasets.get("B", dataset.id)).toMatchObject({ name: "published", itemCount: 2 });
    expect(await datasets.items("B", dataset.id, {})).toEqual([
      { seq: 1, data: null }, { seq: 2, data: { profile: "fresh" } },
    ]);
  });

  it("leaves the prefilled container and pointer intact after lease expiry", async () => {
    const run = await runs.enqueue("A", "crawl"), claimed = await runs.claimNext(now, 1000);
    const dataset = await datasets.create("A", { name: "draft", runId: run.id });
    await datasets.append("A", dataset.id, ["preserved"]);
    await runs.completeWithResults(run.id, claimed!.claimToken!, {
      datasetName: "expired", items: ["overwrite"],
    }, new Date(now.getTime() + 1000));
    expect((await runs.get("A", run.id))?.datasetId).toBeNull();
    expect(await datasets.get("A", dataset.id)).toMatchObject({ name: "draft", itemCount: 1 });
    expect(await datasets.items("A", dataset.id, {})).toEqual([{ seq: 1, data: "preserved" }]);
  });
});
