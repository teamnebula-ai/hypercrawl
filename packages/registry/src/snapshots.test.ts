/**
 * SnapshotStore tests — against an EPHEMERAL Postgres (testcontainers).
 * Proves: load-missing → null; save→load round-trip; upsert replaces the
 * baseline; tenant isolation in code; page_count maintained.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { SnapshotStore } from "./snapshots.js";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "./test-helpers.js";

const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let store: SnapshotStore;

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["local", "other"]);
    store = new SnapshotStore(env.db);
  }, 180_000);

  afterAll(async () => {
    await stopRegistryTestDb(env);
  });
}

describe.skipIf(!RUN)("SnapshotStore (per-tenant crawl baselines)", () => {
  it("loadSnapshot returns null for a stream with no baseline", async () => {
    expect(await store.loadSnapshot("local", "https://x.test/#markdown")).toBeNull();
  });

  it("save → load round-trips the snapshot", async () => {
    await store.saveSnapshot("local", {
      streamKey: "https://x.test/#markdown",
      intent: "markdown",
      seedUrl: "https://x.test/",
      hashes: { "https://x.test/": "h1", "https://x.test/a": "h2" },
    });
    const got = await store.loadSnapshot("local", "https://x.test/#markdown");
    expect(got).not.toBeNull();
    expect(got!.intent).toBe("markdown");
    expect(got!.seedUrl).toBe("https://x.test/");
    expect(got!.hashes).toEqual({ "https://x.test/": "h1", "https://x.test/a": "h2" });
    expect(got!.updatedAt).toBeInstanceOf(Date);
  });

  it("saveSnapshot replaces an existing baseline for the same (tenant, stream)", async () => {
    await store.saveSnapshot("local", {
      streamKey: "https://dupe.test/#data",
      intent: "data",
      seedUrl: "https://dupe.test/",
      hashes: { "https://dupe.test/": "old" },
    });
    await store.saveSnapshot("local", {
      streamKey: "https://dupe.test/#data",
      intent: "data",
      seedUrl: "https://dupe.test/",
      hashes: { "https://dupe.test/": "new", "https://dupe.test/b": "b1" },
    });
    const got = await store.loadSnapshot("local", "https://dupe.test/#data");
    expect(got!.hashes).toEqual({ "https://dupe.test/": "new", "https://dupe.test/b": "b1" });
    // exactly one row for the stream, page_count maintained
    const r = await env.admin.query(
      "SELECT page_count FROM crawl_snapshots WHERE tenant_id = $1 AND stream_key = $2",
      ["local", "https://dupe.test/#data"],
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]!.page_count).toBe(2);
  });

  it("tenant isolation: another tenant cannot load the stream", async () => {
    expect(await store.loadSnapshot("other", "https://x.test/#markdown")).toBeNull();
  });
});
