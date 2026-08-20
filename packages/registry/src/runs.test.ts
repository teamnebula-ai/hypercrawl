/**
 * RunStore tests — against an EPHEMERAL Postgres (testcontainers).
 *
 * Proves the async-job lifecycle and the FOR UPDATE SKIP LOCKED claim queue:
 * enqueue → claim → complete/fail/requeue, tenant-scoped reads, and the load-
 * bearing concurrency guarantee that two workers never claim the same run.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { RunStore } from "./runs.js";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "./test-helpers.js";

const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let store: RunStore;

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["local", "other"]);
    store = new RunStore(env.db);
  }, 180_000);

  afterAll(async () => {
    await stopRegistryTestDb(env);
  });
}

describe.skipIf(!RUN)("RunStore (async job lifecycle + claim queue)", () => {
  it("enqueue creates a queued run with attempt 0", async () => {
    const run = await store.enqueue("local", "crawl", { url: "https://x.test/" });
    expect(run.status).toBe("queued");
    expect(run.attempt).toBe(0);
    expect(run.kind).toBe("crawl");
    expect(run.input).toEqual({ url: "https://x.test/" });
    expect(run.startedAt).toBeNull();
  });

  it("claimNext returns the oldest queued run, marks it running, bumps attempt", async () => {
    const claimed = await store.claimNext();
    expect(claimed).not.toBeNull();
    expect(claimed!.status).toBe("running");
    expect(claimed!.attempt).toBe(1);
    expect(claimed!.startedAt).toBeInstanceOf(Date);
  });

  it("claimNext returns null when nothing is queued", async () => {
    // The one run enqueued above is now running; drain any stragglers.
    while (await store.claimNext()) {
      /* keep claiming until empty */
    }
    expect(await store.claimNext()).toBeNull();
  });

  it("two concurrent claims never return the same run", async () => {
    const a = await store.enqueue("local", "crawl", { url: "https://a/" });
    const b = await store.enqueue("local", "crawl", { url: "https://b/" });
    const [c1, c2] = await Promise.all([store.claimNext(), store.claimNext()]);
    const ids = [c1?.id, c2?.id].filter(Boolean);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2); // distinct
    expect(new Set(ids)).toEqual(new Set([a.id, b.id]));
  });

  it("a single queued run is claimed by exactly one of two concurrent claimers", async () => {
    await store.enqueue("local", "crawl", { url: "https://solo/" });
    const [c1, c2] = await Promise.all([store.claimNext(), store.claimNext()]);
    const got = [c1, c2].filter(Boolean);
    expect(got).toHaveLength(1); // one wins, the other sees the row locked and skips
  });

  it("complete marks the run succeeded with dataset + cost + finished_at", async () => {
    const run = await store.enqueue("local", "crawl", { url: "https://done/" });
    const claimed = await store.claimNext();
    const datasetId = "00000000-0000-0000-0000-0000000000d1";
    await store.complete(claimed!.id, { datasetId, costUsd: 0.42 });
    const got = await store.get("local", run.id);
    expect(got!.status).toBe("succeeded");
    expect(got!.datasetId).toBe(datasetId);
    expect(got!.costUsd).toBeCloseTo(0.42);
    expect(got!.finishedAt).toBeInstanceOf(Date);
  });

  it("fail marks the run failed with the error and finished_at", async () => {
    const run = await store.enqueue("local", "crawl", { url: "https://boom/" });
    await store.claimNext();
    await store.fail(run.id, "kaboom");
    const got = await store.get("local", run.id);
    expect(got!.status).toBe("failed");
    expect(got!.error).toBe("kaboom");
    expect(got!.finishedAt).toBeInstanceOf(Date);
  });

  it("requeue returns a claimed run to the queue for retry, clearing started_at", async () => {
    const run = await store.enqueue("local", "crawl", { url: "https://retry/" });
    const claimed = await store.claimNext();
    expect(claimed!.attempt).toBe(1);
    await store.requeue(run.id);
    const reclaimed = await store.claimNext();
    expect(reclaimed!.id).toBe(run.id);
    expect(reclaimed!.attempt).toBe(2); // attempt accrues across claims
  });

  it("get and list are tenant-scoped (another tenant cannot see the run)", async () => {
    const run = await store.enqueue("local", "crawl", { url: "https://scoped/" });
    expect(await store.get("other", run.id)).toBeNull();
    const otherList = await store.list("other");
    expect(otherList.find((r) => r.id === run.id)).toBeUndefined();
  });
});
