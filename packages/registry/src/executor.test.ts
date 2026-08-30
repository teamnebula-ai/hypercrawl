/**
 * RunExecutor tests — against an EPHEMERAL Postgres (testcontainers).
 *
 * Proves the milestone-3 gate: a queued run is claimed, dispatched to its
 * kind's handler, its output lands in a fresh dataset, and the run is completed.
 * Also proves the retry policy: a throwing handler requeues until attempts are
 * exhausted, then the run is terminally failed.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { RunExecutor, RunHandlerError, type RunHandler } from "./executor.js";
import { RunStore } from "./runs.js";
import { DatasetStore } from "./datasets.js";
import { WebhookStore } from "./webhooks.js";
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
let webhookStore: WebhookStore;

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["local"]);
    runStore = new RunStore(env.db);
    datasetStore = new DatasetStore(env.db);
    webhookStore = new WebhookStore(env.db);
  }, 180_000);

  // Each test drives the claim queue, so start every one from an empty queue —
  // otherwise a run left over from a prior test (claimNext takes the oldest) is
  // processed instead of the one under test. Deleting runs cascades to datasets.
  beforeEach(async () => {
    await env.admin.query("DELETE FROM runs");
    await env.admin.query("DELETE FROM webhooks");
  });

  afterAll(async () => {
    await stopRegistryTestDb(env);
  });
}

function makeExecutor(
  handlers: Record<string, RunHandler>,
  maxAttempts = 3,
): RunExecutor {
  return new RunExecutor({ runStore, handlers, maxAttempts });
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
    const run = await runStore.enqueue("local", "crawl", {
      url: "https://x.test/",
    });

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
    const exec = makeExecutor(
      {
        crawl: async () => {
          throw new Error("boom");
        },
      },
      3,
    );
    const run = await runStore.enqueue("local", "crawl", {});
    await exec.runOnce();
    const after = await runStore.get("local", run.id);
    expect(after!.status).toBe("queued"); // back in the queue for retry
    expect(after!.attempt).toBe(1);
  });

  it("reuses and replaces the dataset when completion fails after results land", async () => {
    let handlerAttempt = 0;
    let failComplete = true;
    const flakyRunStore = {
      claimNext: () => runStore.claimNext(),
      completeWithResults: async (
        ...args: Parameters<RunStore["completeWithResults"]>
      ) => {
        if (failComplete) {
          failComplete = false;
          throw new Error("transient complete failure");
        }
        return runStore.completeWithResults(...args);
      },
      fail: (...args: Parameters<RunStore["fail"]>) => runStore.fail(...args),
      requeue: (...args: Parameters<RunStore["requeue"]>) =>
        runStore.requeue(...args),
    } as unknown as RunStore;
    const exec = new RunExecutor({
      runStore: flakyRunStore,
      handlers: {
        crawl: async () => ({
          items: [{ handlerAttempt: ++handlerAttempt }],
          costUsd: 0.02,
        }),
      },
    });
    const run = await runStore.enqueue("local", "crawl", {});

    await exec.runOnce();
    await exec.runOnce();

    const datasets = await env.admin.query<{ id: string }>(
      "SELECT id FROM hypercrawl.datasets WHERE run_id = $1",
      [run.id],
    );
    expect(datasets.rows).toHaveLength(1);
    const items = await datasetStore.items("local", datasets.rows[0]!.id, {});
    expect(items.map((item) => item.data)).toEqual([{ handlerAttempt: 2 }]);
    expect((await runStore.get("local", run.id))!.costUsd).toBeCloseTo(0.04);
  });

  it("terminally fails a run once attempts are exhausted", async () => {
    const exec = makeExecutor(
      {
        crawl: async () => {
          throw new Error("always");
        },
      },
      1,
    );
    const run = await runStore.enqueue("local", "crawl", {});
    await exec.runOnce(); // attempt 1 >= maxAttempts 1 -> failed
    const after = await runStore.get("local", run.id);
    expect(after!.status).toBe("failed");
    expect(after!.error).toBe("always");
  });

  it("keeps the cost of failed attempts in the run ledger across retries", async () => {
    let attempt = 0;
    const exec = makeExecutor({
      acquire: async () => {
        attempt++;
        if (attempt < 3) throw new RunHandlerError("blocked", 0.02);
        return { items: [{ ok: true }], costUsd: 0.01 };
      },
    });
    const run = await runStore.enqueue("local", "acquire", {});

    await exec.runOnce();
    expect((await runStore.get("local", run.id))!.costUsd).toBeCloseTo(0.02);
    await exec.runOnce();
    expect((await runStore.get("local", run.id))!.costUsd).toBeCloseTo(0.04);
    await exec.runOnce();

    const finished = await runStore.get("local", run.id);
    expect(finished!.status).toBe("succeeded");
    expect(finished!.costUsd).toBeCloseTo(0.05);
  });

  it("renews the fenced claim while a handler is still running", async () => {
    let renewals = 0;
    const renewingStore = {
      claimNext: (...args: Parameters<RunStore["claimNext"]>) =>
        runStore.claimNext(...args),
      renewClaim: async (...args: Parameters<RunStore["renewClaim"]>) => {
        renewals++;
        return runStore.renewClaim(...args);
      },
      completeWithResults: (
        ...args: Parameters<RunStore["completeWithResults"]>
      ) => runStore.completeWithResults(...args),
      fail: (...args: Parameters<RunStore["fail"]>) => runStore.fail(...args),
      requeue: (...args: Parameters<RunStore["requeue"]>) =>
        runStore.requeue(...args),
    } as unknown as RunStore;
    const exec = new RunExecutor({
      runStore: renewingStore,
      handlers: {
        crawl: async () => {
          await new Promise((resolve) => setTimeout(resolve, 35));
          return { items: [] };
        },
      },
      leaseMs: 60,
      heartbeatMs: 5,
    });
    await runStore.enqueue("local", "crawl", {});

    await exec.runOnce();

    expect(renewals).toBeGreaterThan(0);
  });

  it("does not treat one heartbeat database error as proof that the claim was lost", async () => {
    let renewals = 0;
    let releaseHandler: (() => void) | undefined;
    const uncertainStore = {
      claimNext: (...args: Parameters<RunStore["claimNext"]>) =>
        runStore.claimNext(...args),
      renewClaim: async (...args: Parameters<RunStore["renewClaim"]>) => {
        renewals++;
        if (renewals === 1) throw new Error("transient heartbeat failure");
        return runStore.renewClaim(...args);
      },
      completeWithResults: (
        ...args: Parameters<RunStore["completeWithResults"]>
      ) => runStore.completeWithResults(...args),
      fail: (...args: Parameters<RunStore["fail"]>) => runStore.fail(...args),
      requeue: (...args: Parameters<RunStore["requeue"]>) =>
        runStore.requeue(...args),
    } as unknown as RunStore;
    const exec = new RunExecutor({
      runStore: uncertainStore,
      handlers: {
        crawl: async () => {
          await new Promise<void>((resolve) => {
            releaseHandler = resolve;
          });
          return { items: [{ ok: true }], costUsd: 0.01 };
        },
      },
      leaseMs: 60,
      heartbeatMs: 5,
    });
    const run = await runStore.enqueue("local", "crawl", {});
    const running = exec.runOnce();
    for (let i = 0; i < 100 && renewals === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(renewals).toBe(1);
    releaseHandler!();
    await running;

    const finished = await runStore.get("local", run.id);
    expect(finished!.status).toBe("succeeded");
    expect(finished!.costUsd).toBeCloseTo(0.01);
  });

  it("drain runs every queued job and reports how many ran", async () => {
    const exec = makeExecutor({ crawl: async () => ({ items: [{ ok: 1 }] }) });
    await runStore.enqueue("local", "crawl", { n: 1 });
    await runStore.enqueue("local", "crawl", { n: 2 });
    const ran = await exec.drain();
    expect(ran).toBe(2);
    expect(await exec.runOnce()).toBe("idle");
  });

  it("commits a succeeded run and its webhook delivery outbox together", async () => {
    const hook = await webhookStore.create("local", {
      event: "run.succeeded",
      url: "https://93.184.216.34/hook",
      secret: "s",
    });
    const exec = makeExecutor({ crawl: async () => ({ items: [] }) });
    const run = await runStore.enqueue("local", "crawl", {});

    await exec.runOnce();

    const deliveries = await env.admin.query<{
      webhook_id: string;
      run_id: string;
    }>(
      "SELECT webhook_id, run_id FROM hypercrawl.webhook_deliveries WHERE run_id = $1",
      [run.id],
    );
    expect(deliveries.rows).toEqual([{ webhook_id: hook.id, run_id: run.id }]);
  });
});
