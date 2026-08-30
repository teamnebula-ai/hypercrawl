/**
 * RunStore tests — against an EPHEMERAL Postgres (testcontainers).
 *
 * Proves the async-job lifecycle and the FOR UPDATE SKIP LOCKED claim queue:
 * enqueue → claim → complete/fail/requeue, tenant-scoped reads, and the load-
 * bearing concurrency guarantee that two workers never claim the same run.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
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
let store: RunStore;

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["local", "other"]);
    store = new RunStore(env.db);
  }, 180_000);

  beforeEach(async () => {
    await env.admin.query("DELETE FROM runs");
  });

  afterAll(async () => {
    await stopRegistryTestDb(env);
  });
}

describe.skipIf(!RUN)("RunStore (async job lifecycle + claim queue)", () => {
  it("enqueue creates a queued run with attempt 0", async () => {
    const run = await store.enqueue("local", "crawl", {
      url: "https://x.test/",
    });
    expect(run.status).toBe("queued");
    expect(run.attempt).toBe(0);
    expect(run.kind).toBe("crawl");
    expect(run.input).toEqual({ url: "https://x.test/" });
    expect(run.startedAt).toBeNull();
  });

  it("claimNext returns the oldest queued run, marks it running, bumps attempt", async () => {
    await store.enqueue("local", "crawl", { url: "https://x.test/" });
    const claimed = await store.claimNext();
    expect(claimed).not.toBeNull();
    expect(claimed!.status).toBe("running");
    expect(claimed!.attempt).toBe(1);
    expect(claimed!.startedAt).toBeInstanceOf(Date);
  });

  it("claimNext returns null when nothing is queued", async () => {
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
    await store.complete(claimed!.id, claimed!.claimToken!, {
      datasetId,
      costUsd: 0.42,
    });
    const got = await store.get("local", run.id);
    expect(got!.status).toBe("succeeded");
    expect(got!.datasetId).toBe(datasetId);
    expect(got!.costUsd).toBeCloseTo(0.42);
    expect(got!.finishedAt).toBeInstanceOf(Date);
  });

  it("fail marks the run failed with the error and finished_at", async () => {
    const run = await store.enqueue("local", "crawl", { url: "https://boom/" });
    const claimed = await store.claimNext();
    await store.fail(run.id, claimed!.claimToken!, "kaboom");
    const got = await store.get("local", run.id);
    expect(got!.status).toBe("failed");
    expect(got!.error).toBe("kaboom");
    expect(got!.finishedAt).toBeInstanceOf(Date);
  });

  it("requeue returns a claimed run to the queue for retry, clearing started_at", async () => {
    const run = await store.enqueue("local", "crawl", {
      url: "https://retry/",
    });
    const claimed = await store.claimNext();
    expect(claimed!.attempt).toBe(1);
    await store.requeue(run.id, claimed!.claimToken!);
    const reclaimed = await store.claimNext();
    expect(reclaimed!.id).toBe(run.id);
    expect(reclaimed!.attempt).toBe(2); // attempt accrues across claims
  });

  it("reclaims an expired run and fences the stale worker token", async () => {
    const run = await store.enqueue("local", "crawl", {});
    const t0 = new Date("2026-06-01T00:00:00Z");
    const first = await store.claimNext(t0, 1_000);
    expect(
      await store.claimNext(new Date(t0.getTime() + 999), 1_000),
    ).toBeNull();

    const reclaimed = await store.claimNext(
      new Date(t0.getTime() + 1_001),
      1_000,
    );
    expect(reclaimed!.id).toBe(run.id);
    expect(reclaimed!.attempt).toBe(2);
    expect(reclaimed!.claimToken).not.toBe(first!.claimToken);

    await store.fail(run.id, first!.claimToken!, "stale worker");
    expect((await store.get("local", run.id))!.status).toBe("running");
    await store.requeue(run.id, reclaimed!.claimToken!);
  });

  it("renews an active run lease without allowing a stale token to extend it", async () => {
    const run = await store.enqueue("local", "crawl", {});
    const t0 = new Date("2026-06-01T00:00:00Z");
    const claimed = await store.claimNext(t0, 1_000);

    expect(
      await store.renewClaim(
        run.id,
        claimed!.claimToken!,
        new Date(t0.getTime() + 900),
        1_000,
      ),
    ).toBe(true);
    expect(
      await store.claimNext(new Date(t0.getTime() + 1_500), 1_000),
    ).toBeNull();
    expect(
      await store.renewClaim(
        run.id,
        "00000000-0000-0000-0000-000000000000",
        t0,
        1_000,
      ),
    ).toBe(false);
  });

  it("prevents a stale worker from replacing the reclaimed worker's published dataset", async () => {
    const run = await store.enqueue("local", "crawl", {});
    const t0 = new Date("2026-06-01T00:00:00Z");
    const stale = await store.claimNext(t0, 1_000);
    const current = await store.claimNext(
      new Date(t0.getTime() + 1_001),
      1_000,
    );

    await store.completeWithResults(run.id, current!.claimToken!, {
      datasetName: "current",
      items: [{ worker: "current" }],
    });
    await store.completeWithResults(run.id, stale!.claimToken!, {
      datasetName: "stale",
      items: [{ worker: "stale" }],
    });

    const finished = await store.get("local", run.id);
    const items = await new DatasetStore(env.db).items(
      "local",
      finished!.datasetId!,
      {},
    );
    expect(items.map((item) => item.data)).toEqual([{ worker: "current" }]);
  });

  it("get and list are tenant-scoped (another tenant cannot see the run)", async () => {
    const run = await store.enqueue("local", "crawl", {
      url: "https://scoped/",
    });
    expect(await store.get("other", run.id)).toBeNull();
    const otherList = await store.list("other");
    expect(otherList.find((r) => r.id === run.id)).toBeUndefined();
  });
});
