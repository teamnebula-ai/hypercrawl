/**
 * RunExecutor tests — against an EPHEMERAL Postgres (testcontainers).
 *
 * Proves the milestone-3 gate: a queued run is claimed, dispatched to its
 * kind's handler, its output lands in a fresh dataset, and the run is completed.
 * Also proves the retry policy: a throwing handler requeues until attempts are
 * exhausted, then the run is terminally failed.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { RunExecutor, type RunHandler } from "./executor.js";
import { RunStore } from "./runs.js";
import { DatasetStore } from "./datasets.js";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "./test-helpers.js";

const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let runStore: RunStore;
let datasetStore: DatasetStore;

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["local"]);
    runStore = new RunStore(env.db);
    datasetStore = new DatasetStore(env.db);
  }, 180_000);

  // Each test drives the claim queue, so start every one from an empty queue —
  // otherwise a run left over from a prior test (claimNext takes the oldest) is
  // processed instead of the one under test. Deleting runs cascades to datasets.
  beforeEach(async () => {
    await env.admin.query("DELETE FROM runs");
  });

  afterAll(async () => {
    await stopRegistryTestDb(env);
  });
}

function makeExecutor(handlers: Record<string, RunHandler>, maxAttempts = 3): RunExecutor {
  return new RunExecutor({ runStore, datasetStore, handlers, maxAttempts });
}

describe.skipIf(!RUN)("RunExecutor", () => {
  it("runOnce is idle when the queue is empty", async () => {
    const exec = makeExecutor({});
    expect(await exec.runOnce()).toBe("idle");
  });

  it("runs a queued job and lands its output in a dataset", async () => {
    const handler: RunHandler = async (input) => ({
      items: [{ url: (input as { url: string }).url, ok: true }],
      costUsd: 0.01,
    });
    const exec = makeExecutor({ crawl: handler });
    const run = await runStore.enqueue("local", "crawl", { url: "https://x.test/" });

    expect(await exec.runOnce()).toBe("ran");

    const finished = await runStore.get("local", run.id);
    expect(finished!.status).toBe("succeeded");
    expect(finished!.datasetId).not.toBeNull();
    expect(finished!.costUsd).toBeCloseTo(0.01);

    const items = await datasetStore.items("local", finished!.datasetId!, {});
    expect(items).toHaveLength(1);
    expect(items[0]!.data).toEqual({ url: "https://x.test/", ok: true });
  });

  it("requeues a throwing run while attempts remain", async () => {
    const exec = makeExecutor({ crawl: async () => { throw new Error("boom"); } }, 3);
    const run = await runStore.enqueue("local", "crawl", {});
    await exec.runOnce();
    const after = await runStore.get("local", run.id);
    expect(after!.status).toBe("queued"); // back in the queue for retry
    expect(after!.attempt).toBe(1);
  });

  it("terminally fails a run once attempts are exhausted", async () => {
    const exec = makeExecutor({ crawl: async () => { throw new Error("always"); } }, 1);
    const run = await runStore.enqueue("local", "crawl", {});
    await exec.runOnce(); // attempt 1 >= maxAttempts 1 -> failed
    const after = await runStore.get("local", run.id);
    expect(after!.status).toBe("failed");
    expect(after!.error).toBe("always");
  });

  it("drain runs every queued job and reports how many ran", async () => {
    const exec = makeExecutor({ crawl: async () => ({ items: [{ ok: 1 }] }) });
    await runStore.enqueue("local", "crawl", { n: 1 });
    await runStore.enqueue("local", "crawl", { n: 2 });
    const ran = await exec.drain();
    expect(ran).toBe(2);
    expect(await exec.runOnce()).toBe("idle");
  });

  it("emits run.succeeded on completion (for webhook fan-out)", async () => {
    const events: Array<{ event: string; runId: string }> = [];
    const exec = new RunExecutor({
      runStore,
      datasetStore,
      handlers: { crawl: async () => ({ items: [] }) },
      onFinish: (event, run) => {
        events.push({ event, runId: run.id });
      },
    });
    const run = await runStore.enqueue("local", "crawl", {});
    await exec.runOnce();
    expect(events).toEqual([{ event: "run.succeeded", runId: run.id }]);
  });

  it("emits run.failed only on terminal failure, not on a retry", async () => {
    const events: string[] = [];
    const throwing: RunHandler = async () => {
      throw new Error("x");
    };
    // maxAttempts 2: first failure requeues (no event), second is terminal.
    const exec = new RunExecutor({
      runStore,
      datasetStore,
      handlers: { crawl: throwing },
      maxAttempts: 2,
      onFinish: (event) => {
        events.push(event);
      },
    });
    await runStore.enqueue("local", "crawl", {});
    await exec.runOnce(); // attempt 1 -> requeue, no emit
    expect(events).toEqual([]);
    await exec.runOnce(); // attempt 2 -> terminal fail, emit
    expect(events).toEqual(["run.failed"]);
  });
});
