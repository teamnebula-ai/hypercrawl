import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime } from "../../registry/src/test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "../../registry/src/runtime-test-helpers.js";
import { PostgresRouteLogStore, recordOutcome, type RouteFeatures } from "./index.js";

let env: RuntimeTestEnv | undefined;
const RUN = hasContainerRuntime();
if (RUN) beforeAll(async () => { env = await startRuntimeTestDb(["A", "B"]); }, 180_000);
if (RUN) afterAll(async () => stopRuntimeTestDb(env));

const f: RouteFeatures = { host: "shop.test", pathTemplate: "/p/:id", intent: "data", authState: "session", pageClass: "product", hour: 7 };
const key = { host: "shop.test", pathTemplate: "/p/:id", intent: "data" };

describe.skipIf(!RUN)("PostgresRouteLogStore", () => {
  it("round-trips a priced row with every feature through the tenant's RLS context", async () => {
    const store = new PostgresRouteLogStore();
    const row = await recordOutcome(store, "A", {
      features: f, candidateId: "replay@2", outcome: "fail", failureKind: "blocked", latencyMs: 640,
      proxyBytes: 250_000_000, modelUsd: 0.004, at: Date.UTC(2026, 11, 13, 7, 0, 0),
    });
    expect(row.usd).toBeCloseTo(1.754, 10);
    expect(await store.recent("A", key, 10)).toEqual([row]);
    expect(await store.recent("B", key, 10)).toEqual([]);
  });

  it("returns the newest N per candidate, newest first", async () => {
    const store = new PostgresRouteLogStore();
    for (let i = 0; i < 4; i++) await recordOutcome(store, "B", { features: f, candidateId: "a", outcome: "success", latencyMs: i, at: 1_000 + i });
    for (let i = 0; i < 3; i++) await recordOutcome(store, "B", { features: f, candidateId: "b", outcome: "needs_reauthoring", latencyMs: i, at: 2_000 + i });
    await recordOutcome(store, "B", { features: { ...f, intent: "read" }, candidateId: "a", outcome: "fail", latencyMs: 1, at: 3_000 });
    const got = await store.recent("B", key, 2);
    expect(got.map((r) => [r.candidateId, r.at, r.outcome])).toEqual([
      ["b", 2002, "needs_reauthoring"], ["b", 2001, "needs_reauthoring"], ["a", 1003, "success"], ["a", 1002, "success"],
    ]);
  });

  it("uses an injected client as given", async () => {
    const store = new PostgresRouteLogStore({ db: env!.db });
    await recordOutcome(store, "A", { features: { ...f, host: "other.test" }, candidateId: "x", outcome: "success", latencyMs: 1, at: 5 });
    expect((await store.recent("A", { ...key, host: "other.test" }, 5)).length).toBe(1);
  });

  it("prune deletes only the tenant's rows older than the cutoff", async () => {
    const store = new PostgresRouteLogStore();
    const k = { ...key, host: "prune.test" };
    await recordOutcome(store, "A", { features: { ...f, host: "prune.test" }, candidateId: "p", outcome: "success", latencyMs: 1, at: 10_000 });
    await recordOutcome(store, "A", { features: { ...f, host: "prune.test" }, candidateId: "p", outcome: "success", latencyMs: 1, at: 50_000 });
    await recordOutcome(store, "B", { features: { ...f, host: "prune.test" }, candidateId: "p", outcome: "success", latencyMs: 1, at: 10_000 });
    // A also holds the at=5 row from the injected-client test above: both are older than the cutoff.
    expect(await store.prune("A", 20_000)).toBe(2);
    expect((await store.recent("A", k, 10)).map((r) => r.at)).toEqual([50_000]);
    expect((await store.recent("B", k, 10)).length).toBe(1);
  });
});
