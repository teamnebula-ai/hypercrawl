/**
 * PostgresIdempotencyStore against a real Postgres built from the db package's
 * numbered migrations (the same DDL production runs: tenant FK, FORCE RLS).
 * Needs a container runtime; skipped without one, like the db schema suites.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime } from "../../registry/src/test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "../../registry/src/runtime-test-helpers.js";
import { ScriptSchema } from "./schema.js";
import { runScript } from "./runtime.js";
import { PostgresIdempotencyStore } from "./idempotency-pg.js";
import * as pgStore from "./idempotency-pg.js";
import { FakeSite } from "./__fixtures__/fake-site.js";
import { postScript } from "./__fixtures__/post-script.js";

const RUN = hasContainerRuntime();
let env: RuntimeTestEnv | undefined;

if (RUN) beforeAll(async () => {
  env = await startRuntimeTestDb(["A", "B"]);
}, 180_000);
if (RUN) afterAll(async () => stopRuntimeTestDb(env));

it("ships no ad-hoc DDL: the table comes only from the db migration", () => {
  expect(Object.keys(pgStore)).not.toContain("ensureScriptReceiptsTable");
  expect(Object.keys(pgStore)).not.toContain("SCRIPT_RECEIPTS_DEV_DDL");
});

describe.skipIf(!RUN)("PostgresIdempotencyStore (migrated schema)", () => {
  let store: PostgresIdempotencyStore;
  beforeAll(() => {
    store = new PostgresIdempotencyStore(env!.admin);
  });

  it("claims once, returns the existing record afterwards, and settles", async () => {
    const rec = { scope: "A", key: "k1", scriptId: "s", scriptVersion: 3 };
    expect(await store.get("A", "k1")).toBeNull();
    expect(await store.claim(rec)).toEqual({ claimed: true });
    const again = await store.claim(rec);
    expect(again.claimed).toBe(false);
    if (!again.claimed) expect(again.existing).toMatchObject({ key: "k1", status: "pending", scriptId: "s", scriptVersion: 3 });
    await store.settle("A", "k1", "succeeded", { resultUrl: "http://x.test/1" });
    expect(await store.get("A", "k1")).toMatchObject({ status: "succeeded", result: { resultUrl: "http://x.test/1" } });
  });

  it("only one of many concurrent claims wins", async () => {
    const pooled = new PostgresIdempotencyStore(env!.pool);
    const rec = { scope: "A", key: "race", scriptId: "s", scriptVersion: 1 };
    const results = await Promise.all(Array.from({ length: 8 }, () => pooled.claim(rec)));
    expect(results.filter((r) => r.claimed)).toHaveLength(1);
  });

  it("release drops only a pending claim, so a retry can claim again", async () => {
    const rec = { scope: "A", key: "rel", scriptId: "s", scriptVersion: 1 };
    expect(await store.claim(rec)).toEqual({ claimed: true });
    await store.release("A", "rel");
    expect(await store.get("A", "rel")).toBeNull();
    expect(await store.claim(rec)).toEqual({ claimed: true });
    await store.settle("A", "rel", "in_doubt");
    await store.release("A", "rel");
    expect(await store.get("A", "rel")).toMatchObject({ status: "in_doubt" });
  });

  it("keys are scoped per tenant", async () => {
    expect(await store.claim({ scope: "A", key: "shared", scriptId: "s", scriptVersion: 1 })).toEqual({ claimed: true });
    expect(await store.claim({ scope: "B", key: "shared", scriptId: "s", scriptVersion: 1 })).toEqual({ claimed: true });
  });

  it("refuses a scope that is not a tenant (the migration's FK)", async () => {
    await expect(store.claim({ scope: "not-a-tenant", key: "k", scriptId: "s", scriptVersion: 1 })).rejects.toMatchObject({ code: "23503" });
  });

  it("backs the runtime: a second confirm run with the same inputs is a duplicate", async () => {
    const script = ScriptSchema.parse(postScript());
    const site = new FakeSite();
    const a = await runScript(script, { text: "pg-once" }, { driver: site, mode: "confirm", store, scope: "B" });
    expect(a.status).toBe("succeeded");
    const b = await runScript(script, { text: "pg-once" }, { driver: site, mode: "confirm", store, scope: "B" });
    expect(b.status).toBe("duplicate");
    expect(site.submits).toEqual(["pg-once"]);
  });
});
