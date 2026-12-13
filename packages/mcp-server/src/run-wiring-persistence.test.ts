import { prepareWebhook, WebhookStore, type PreparedWebhook } from "@hypercrawl/registry";
import { lookup } from "node:dns/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeAppDb, closeDb, withTenantContext } from "@hypercrawl/db";
import { hasContainerRuntime } from "../../registry/src/test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "../../registry/src/runtime-test-helpers.js";
import { buildRunSeams, buildRunStores } from "./run-wiring.js";

// Webhook signing secrets are sealed at rest (crypto.ts keyring).
process.env.SESSION_ENC_KEY ??= Buffer.alloc(32, 9).toString("base64");

vi.mock("node:dns/promises", async (original) => ({ ...await original<typeof import("node:dns/promises")>(), lookup: vi.fn() }));

describe.skipIf(!hasContainerRuntime())("run seams restricted PostgreSQL", () => {
  let env: RuntimeTestEnv;
  beforeAll(async () => { env = await startRuntimeTestDb(); }, 180_000);
  afterAll(async () => { await closeAppDb(); await closeDb(); await stopRuntimeTestDb(env); });
  it("resolves hostnames before the real tenant transaction opens", async () => {
    let inTransaction = false;
    const dns = vi.mocked(lookup as (host: string, opts: { all: true }) => Promise<{ address: string; family: number }[]>);
    dns.mockImplementation(async () => {
      if (inTransaction) throw new Error("DNS held the tenant transaction");
      return [{ address: "1.1.1.1", family: 4 }];
    });
    const seam = buildRunSeams("A", {}, async (tenant, fn) => {
      inTransaction = true;
      try { return await withTenantContext(tenant, (tx) => fn(buildRunStores(tx))); }
      finally { inTransaction = false; }
    });
    const hook = await seam.createWebhook("A", { event: "run.failed", url: "https://fixture.example/hook", secret: "b".repeat(32) });
    expect(hook.url).toBe("https://fixture.example/hook"); expect(dns).toHaveBeenCalledTimes(1);
  });
  it("rejects forged and wrong-tenant preparation before insertion, retaining hidden snapshots", async () => {
    const store = new WebhookStore(env.db);
    await expect(store.createPrepared("A", {} as PreparedWebhook)).rejects.toThrow("prepared webhook");
    const input = { event: "run.failed" as const, url: "https://1.1.1.1/prepared", secret: "c".repeat(32) };
    const prepared = await prepareWebhook("A", input);
    expect(JSON.stringify(prepared)).toBe("{}"); input.url = "https://127.0.0.1/";
    await expect(store.createPrepared("B", prepared)).rejects.toThrow("prepared webhook");
    expect((await store.createPrepared("A", prepared)).url).toBe("https://1.1.1.1/prepared");
    await expect(withTenantContext("B", (tx) => new WebhookStore(tx).createPrepared("A", prepared))).rejects.toThrow();
  });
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
