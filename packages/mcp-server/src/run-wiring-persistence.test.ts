import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeAppDb, closeDb } from "@hypercrawl/db";
import { hasContainerRuntime } from "../../registry/src/test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "../../registry/src/runtime-test-helpers.js";
import { buildRunSeams, buildRunStores } from "./run-wiring.js";

describe.skipIf(!hasContainerRuntime())("run seams restricted PostgreSQL", () => {
  let env: RuntimeTestEnv;
  beforeAll(async () => { env = await startRuntimeTestDb(); }, 180_000);
  afterAll(async () => { await closeAppDb(); await closeDb(); await stopRuntimeTestDb(env); });
  it("publishes through the app tenant transaction while service workers preserve fenced outcomes", async () => {
    const handlers = { crawl: async () => ({ items: [] }) };
    const a = buildRunSeams("A", handlers), b = buildRunSeams("B", handlers);
    const run = await a.enqueueRun("A", "crawl", { url: "https://example.test" });
    expect(await b.getRun("B", run.id)).toBeNull();
    const stores = buildRunStores(env.db), claimed = await stores.runStore.claimNext();
    expect(claimed?.id).toBe(run.id);
    await stores.runStore.completeWithResults(run.id, claimed!.claimToken!, { datasetName: "fixture", items: [{ value: 1 }], costUsd: 0 });
    const done = await a.getRun("A", run.id);
    expect(done).toMatchObject({ status: "succeeded", costUsd: 0 });
    expect(await a.getDataset("A", done!.datasetId!, {})).toMatchObject({ dataset: { runId: run.id, itemCount: 1 }, items: [{ seq: 1, data: { value: 1 } }] });
    expect(await b.getDataset("B", done!.datasetId!, {})).toEqual({ dataset: null, items: [] });
    const schedule = await a.createSchedule("A", { cron: "0 * * * *", runKind: "crawl" });
    expect((await a.listSchedules("A"))[0]?.id).toBe(schedule.id);
    expect(await b.listSchedules("B")).toEqual([]);
    const hook = await a.createWebhook("A", { event: "run.succeeded", url: "https://1.1.1.1/hook", secret: "a".repeat(32) });
    expect((await a.listWebhooks("A"))[0]?.id).toBe(hook.id);
    expect(await b.listWebhooks("B")).toEqual([]);
    expect(JSON.stringify([done, hook])).not.toMatch(/secret|claimToken/);
  });
});
