import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROXY_USD_PER_GB,
  MemoryRouteLogStore,
  priceRequest,
  recordOutcome,
  summarize,
  statsFromCapabilityMemory,
  type RouteFeatures,
  type RouteRecord,
} from "./index.js";

const features = (over: Partial<RouteFeatures> = {}): RouteFeatures => ({
  host: "shop.test", pathTemplate: "/p/:id", intent: "data", authState: "anonymous", pageClass: "product", hour: 9, ...over,
});

const rec = (candidateId: string, outcome: RouteRecord["outcome"], at: number, over: Partial<RouteRecord> = {}): RouteRecord => ({
  features: features(), candidateId, outcome, failureKind: outcome === "success" ? null : "blocked",
  latencyMs: 100, proxyBytes: 0, proxyUsd: 0, modelUsd: 0, usd: 0, at, ...over,
});

describe("cost pricing", () => {
  it("prices proxy bytes at $7/GB by default (decimal GB) plus model dollars", () => {
    expect(DEFAULT_PROXY_USD_PER_GB).toBe(7);
    const p = priceRequest({ proxyBytes: 500_000_000, modelUsd: 0.01 });
    expect(p.proxyUsd).toBeCloseTo(3.5, 10);
    expect(p.modelUsd).toBe(0.01);
    expect(p.usd).toBeCloseTo(3.51, 10);
  });

  it("uses a configured $/GB and treats missing bytes and model cost as zero", () => {
    expect(priceRequest({ proxyBytes: 2_000_000_000 }, 4).usd).toBeCloseTo(8, 10);
    expect(priceRequest({}).usd).toBe(0);
  });

  it("refuses negative or non-finite inputs", () => {
    expect(() => priceRequest({ proxyBytes: -1 })).toThrow();
    expect(() => priceRequest({ modelUsd: Number.NaN })).toThrow();
    expect(() => priceRequest({ proxyBytes: 1 }, -2)).toThrow();
  });
});

describe("memory request log store", () => {
  it("recordOutcome prices and appends one row with every feature", async () => {
    const store = new MemoryRouteLogStore();
    const row = await recordOutcome(store, "t1", {
      features: features(), candidateId: "api-replay@1", outcome: "fail", failureKind: "blocked",
      latencyMs: 812, proxyBytes: 1_000_000_000, modelUsd: 0.002, at: 1000,
    }, { usdPerGb: 7 });
    expect(row.usd).toBeCloseTo(7.002, 10);
    expect(row.proxyUsd).toBeCloseTo(7, 10);
    const got = await store.recent("t1", { host: "shop.test", pathTemplate: "/p/:id", intent: "data" }, 10);
    expect(got).toEqual([row]);
    expect(got[0]!.features).toEqual(features());
  });

  it("returns the newest N per candidate for one key, newest first, and isolates tenants and keys", async () => {
    const store = new MemoryRouteLogStore();
    for (let i = 0; i < 5; i++) await store.append("t1", rec("a", "success", i));
    for (let i = 0; i < 3; i++) await store.append("t1", rec("b", "fail", 10 + i));
    await store.append("t2", rec("a", "fail", 100));
    await store.append("t1", rec("a", "fail", 200, { features: features({ intent: "read" }) }));
    const got = await store.recent("t1", { host: "shop.test", pathTemplate: "/p/:id", intent: "data" }, 2);
    expect(got.map((r) => [r.candidateId, r.at])).toEqual([["b", 12], ["b", 11], ["a", 4], ["a", 3]]);
  });

  it("drops the oldest rows past its bound", async () => {
    const store = new MemoryRouteLogStore({ maxRecords: 3 });
    for (let i = 0; i < 5; i++) await store.append("t1", rec("a", "success", i));
    const got = await store.recent("t1", { host: "shop.test", pathTemplate: "/p/:id", intent: "data" }, 10);
    expect(got.map((r) => r.at)).toEqual([4, 3, 2]);
  });

  it("refuses a record without a candidate or with an unknown outcome", async () => {
    const store = new MemoryRouteLogStore();
    await expect(recordOutcome(store, "t1", { features: features(), candidateId: "", outcome: "success", latencyMs: 1 })).rejects.toThrow();
    await expect(recordOutcome(store, "t1", { features: features(), candidateId: "a", outcome: "maybe" as never, latencyMs: 1 })).rejects.toThrow();
  });
});

describe("summarize", () => {
  it("counts runs and successes over the window and averages $ and latency", () => {
    const rows = [
      rec("a", "success", 5, { usd: 0.02, latencyMs: 200 }),
      rec("a", "fail", 4, { usd: 0.04, latencyMs: 400 }),
      rec("a", "success", 3, { usd: 0.0, latencyMs: 0 }),
    ];
    const s = summarize(rows, 2).get("a")!;
    expect(s).toMatchObject({ runs: 2, successes: 1, needsReauthoring: false });
    expect(s.meanUsd).toBeCloseTo(0.03, 10);
    expect(s.meanLatencyMs).toBe(300);
  });

  it("flags a candidate whose newest outcome is needs_reauthoring", () => {
    const s = summarize([rec("a", "needs_reauthoring", 9), rec("a", "success", 8)], 10).get("a")!;
    expect(s.needsReauthoring).toBe(true);
    expect(s.runs).toBe(2);
    expect(s.successes).toBe(1);
    expect(summarize([rec("a", "success", 9), rec("a", "needs_reauthoring", 8)], 10).get("a")!.needsReauthoring).toBe(false);
  });

  it("reads capability_memory tier counts as candidate stats", () => {
    const m = statsFromCapabilityMemory([
      { tier: 0, successCount: 19, attemptCount: 20, totalCostUsd: 0.02 },
      { tier: 3, successCount: 0, attemptCount: 0, totalCostUsd: 0 },
    ]);
    expect(m.get("tier:0")).toMatchObject({ runs: 20, successes: 19, needsReauthoring: false });
    expect(m.get("tier:0")!.meanUsd).toBeCloseTo(0.001, 10);
    expect(m.get("tier:3")).toMatchObject({ runs: 0, meanUsd: null });
  });
});

describe("MemoryRouteLogStore keying under eviction and pruning", () => {
  it("recent() stays per tenant and key after the cap evicts old rows and after prune", async () => {
    const store = new MemoryRouteLogStore({ maxRecords: 4 });
    const other = features({ host: "other.test" });
    await store.append("t", rec("a", "success", 1));
    await store.append("t", rec("a", "fail", 2, { features: other }));
    await store.append("u", rec("a", "success", 3));
    await store.append("t", rec("b", "success", 4));
    await store.append("t", rec("a", "success", 5)); // evicts at=1
    const key = { host: "shop.test", pathTemplate: "/p/:id", intent: "data" };
    expect((await store.recent("t", key, 10)).map((r) => r.at)).toEqual([5, 4]);
    expect((await store.recent("t", { ...key, host: "other.test" }, 10)).map((r) => r.at)).toEqual([2]);
    expect((await store.recent("u", key, 10)).map((r) => r.at)).toEqual([3]);
    expect(await store.prune("t", 5)).toBe(2);
    expect((await store.recent("t", key, 10)).map((r) => r.at)).toEqual([5]);
    expect((await store.recent("t", { ...key, host: "other.test" }, 10))).toEqual([]);
    await store.append("t", rec("a", "success", 6));
    expect((await store.recent("t", key, 1)).map((r) => r.at)).toEqual([6]);
    expect(store.all("t").map((r) => r.at)).toEqual([5, 6]);
  });
});
