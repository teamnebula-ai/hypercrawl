/**
 * SnapshotStore list/delete — tenant-scoped management of tracked-crawl
 * baselines, through the restricted runtime login (service role) and the app
 * role inside withTenantContext.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withTenantContext } from "@hypercrawl/db";
import { SnapshotStore } from "./snapshots.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

const RUN = hasContainerRuntime();
let env: RuntimeTestEnv | undefined;
let store: SnapshotStore;

const snap = (streamKey: string, pages: number) => ({
  streamKey,
  intent: "markdown" as const,
  seedUrl: "https://x.test/",
  hashes: Object.fromEntries(Array.from({ length: pages }, (_, i) => [`https://x.test/${i}`, `h${i}`])),
});

if (RUN) beforeAll(async () => {
  env = await startRuntimeTestDb(["A", "B"]);
  store = new SnapshotStore(env.db);
}, 180_000);
if (RUN) beforeEach(async () => {
  await env!.admin.query("DELETE FROM hypercrawl.crawl_snapshots");
});
if (RUN) afterAll(async () => stopRuntimeTestDb(env));

describe.skipIf(!RUN)("SnapshotStore list/delete", () => {
  it("lists only the tenant's streams, newest first, with page counts and no hash maps", async () => {
    await store.saveSnapshot("A", snap("first", 2));
    await store.saveSnapshot("A", snap("second", 3));
    await store.saveSnapshot("B", snap("other", 1));
    const rows = await store.listSnapshots("A");
    expect(rows.map((r) => [r.streamKey, r.pageCount])).toEqual([["second", 3], ["first", 2]]);
    expect(rows[0]).toEqual({ streamKey: "second", intent: "markdown", seedUrl: "https://x.test/", pageCount: 3, updatedAt: expect.any(Date) });
    expect((await store.listSnapshots("B")).map((r) => r.streamKey)).toEqual(["other"]);
  });

  it("deletes exactly the named stream and reports zero when it is gone", async () => {
    await store.saveSnapshot("A", snap("keep", 1));
    await store.saveSnapshot("A", snap("drop", 1));
    expect(await store.deleteSnapshot("A", "drop")).toBe(1);
    expect(await store.loadSnapshot("A", "drop")).toBeNull();
    expect(await store.loadSnapshot("A", "keep")).not.toBeNull();
    expect(await store.deleteSnapshot("A", "drop")).toBe(0);
  });

  it("refuses tenant B deleting tenant A's stream through the service login", async () => {
    await store.saveSnapshot("A", snap("s", 1));
    expect(await store.deleteSnapshot("B", "s")).toBe(0);
    expect(await store.loadSnapshot("A", "s")).not.toBeNull();
  });

  it("deletes and lists through the app role only inside its own tenant", async () => {
    await store.saveSnapshot("A", snap("s", 1));
    expect(await withTenantContext("B", (tx) => new SnapshotStore(tx).listSnapshots("A"))).toEqual([]);
    expect(await withTenantContext("B", (tx) => new SnapshotStore(tx).deleteSnapshot("B", "s"))).toBe(0);
    expect(await withTenantContext("B", (tx) => new SnapshotStore(tx).deleteSnapshot("A", "s"))).toBe(0);
    expect(await store.loadSnapshot("A", "s")).not.toBeNull();
    expect(await withTenantContext("A", (tx) => new SnapshotStore(tx).deleteSnapshot("A", "s"))).toBe(1);
    expect(await store.loadSnapshot("A", "s")).toBeNull();
  });
});
