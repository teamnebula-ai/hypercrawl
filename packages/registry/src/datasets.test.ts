/**
 * DatasetStore tests — against an EPHEMERAL Postgres (testcontainers).
 *
 * Proves: create → append (monotonic per-dataset seq, item_count maintained) →
 * paginated read, and tenant-scoped access. A dataset belongs to a run, so each
 * test seeds a run first (the FK is NOT NULL).
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { DatasetStore } from "./datasets.js";
import { RunStore } from "./runs.js";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "./test-helpers.js";

const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let store: DatasetStore;
let runStore: RunStore;

async function seedRun(tenant: string): Promise<string> {
  const run = await runStore.enqueue(tenant, "crawl", { url: "https://x/" });
  return run.id;
}

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["local", "other"]);
    store = new DatasetStore(env.db);
    runStore = new RunStore(env.db);
  }, 180_000);

  afterAll(async () => {
    await stopRegistryTestDb(env);
  });
}

describe.skipIf(!RUN)("DatasetStore (append-only result store)", () => {
  it("create makes an empty dataset for a run", async () => {
    const runId = await seedRun("local");
    const ds = await store.create("local", { name: "crawl-result", runId });
    expect(ds.name).toBe("crawl-result");
    expect(ds.runId).toBe(runId);
    expect(ds.itemCount).toBe(0);
  });

  it("returns the same dataset when a retried executor creates one for the same run", async () => {
    const runId = await seedRun("local");
    const first = await store.create("local", { name: "first", runId });
    const retry = await store.create("local", { name: "retry", runId });

    expect(retry.id).toBe(first.id);
  });

  it("append assigns monotonic seq and maintains item_count", async () => {
    const runId = await seedRun("local");
    const ds = await store.create("local", { name: "seqd", runId });
    await store.append("local", ds.id, [{ a: 1 }, { a: 2 }]);
    const total = await store.append("local", ds.id, [{ a: 3 }]);
    expect(total).toBe(3);
    const got = await store.get("local", ds.id);
    expect(got!.itemCount).toBe(3);
    const items = await store.items("local", ds.id, {});
    expect(items.map((i) => i.seq)).toEqual([1, 2, 3]);
    expect(items.map((i) => i.data)).toEqual([{ a: 1 }, { a: 2 }, { a: 3 }]);
  });

  it("items paginates by seq via limit/offset", async () => {
    const runId = await seedRun("local");
    const ds = await store.create("local", { name: "paged", runId });
    await store.append("local", ds.id, [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }]);
    const page1 = await store.items("local", ds.id, { limit: 2, offset: 0 });
    const page2 = await store.items("local", ds.id, { limit: 2, offset: 2 });
    const page3 = await store.items("local", ds.id, { limit: 2, offset: 4 });
    expect(page1.map((i) => i.seq)).toEqual([1, 2]);
    expect(page2.map((i) => i.seq)).toEqual([3, 4]);
    expect(page3.map((i) => i.seq)).toEqual([5]);
  });

  it("get is tenant-scoped (another tenant cannot read the dataset)", async () => {
    const runId = await seedRun("local");
    const ds = await store.create("local", { name: "scoped", runId });
    expect(await store.get("other", ds.id)).toBeNull();
    const items = await store.items("other", ds.id, {});
    expect(items).toHaveLength(0);
  });
});
