import { describe, expect, it } from "vitest";
import {
  MemoryRouteLogStore,
  chooseRoute,
  chooseV0,
  chooseV1,
  mulberry32,
  recordOutcome,
  proxyUsdPerGbFromEnv,
  routerConfigFromEnv,
  sampleBeta,
  type CandidateStats,
  type RouteFeatures,
} from "./index.js";

const stats = (runs: number, successes: number, meanUsd: number | null, over: Partial<CandidateStats> = {}): CandidateStats => ({
  runs, successes, meanUsd, meanLatencyMs: null, needsReauthoring: false, ...over,
});
const never = () => 0.999999; // an rng that never explores

describe("router v0: rules plus counts", () => {
  it("picks the cheapest candidate with >= 95% success over at least 10 runs", () => {
    const d = chooseV0(
      [{ id: "fetch" }, { id: "render" }, { id: "residential" }],
      new Map([
        ["fetch", stats(20, 18, 0.0001)], // 90%: below the bar
        ["render", stats(20, 19, 0.003)], // 95%: qualifies
        ["residential", stats(20, 20, 0.03)],
      ]),
      { rng: never },
    );
    expect(d).toMatchObject({ candidateId: "render", reason: "qualified" });
  });

  it("does not trust a perfect rate over fewer than minRuns runs", () => {
    const d = chooseV0(
      [{ id: "cheap" }, { id: "dear" }],
      new Map([["cheap", stats(9, 9, 0.001)], ["dear", stats(10, 10, 0.05)]]),
      { rng: never },
    );
    expect(d.candidateId).toBe("dear");
    expect(chooseV0(
      [{ id: "cheap" }, { id: "dear" }],
      new Map([["cheap", stats(5, 5, 0.001)], ["dear", stats(10, 10, 0.05)]]),
      { rng: never, minRuns: 5 },
    ).candidateId).toBe("cheap");
  });

  it("never picks a candidate flagged needs_reauthoring, by the log or by the caller", () => {
    const m = new Map([
      ["a", stats(50, 50, 0.0001, { needsReauthoring: true })],
      ["b", stats(50, 49, 0.001)],
      ["c", stats(50, 50, 0.0005)],
    ]);
    const d = chooseV0([{ id: "a" }, { id: "b" }, { id: "c", needsReauthoring: true }], m, { rng: never });
    expect(d.candidateId).toBe("b");
    expect(chooseV0([{ id: "a" }], m, { rng: () => 0 })).toMatchObject({ candidateId: null, reason: "none" });
  });

  it("explores an unknown candidate when nothing qualifies, fewest runs first", () => {
    const d = chooseV0(
      [{ id: "known", expectedUsd: 0.01 }, { id: "new1", expectedUsd: 0.02 }, { id: "new2", expectedUsd: 0.001 }],
      new Map([["known", stats(30, 15, 0.01)], ["new1", stats(3, 3, 0.02)]]),
      { rng: never },
    );
    expect(d).toMatchObject({ candidateId: "new2", reason: "explore" });
  });

  it("explores a CHEAPER unknown candidate at the explore rate even when one qualifies", () => {
    const cands = [{ id: "good", expectedUsd: 0.01 }, { id: "cheapNew", expectedUsd: 0.001 }, { id: "dearNew", expectedUsd: 0.5 }];
    const m = new Map([["good", stats(40, 40, 0.01)]]);
    expect(chooseV0(cands, m, { rng: () => 0.01, exploreRate: 0.05 })).toMatchObject({ candidateId: "cheapNew", reason: "explore" });
    expect(chooseV0(cands, m, { rng: () => 0.5, exploreRate: 0.05 })).toMatchObject({ candidateId: "good", reason: "qualified" });
    // Only the dear one is unknown: never worth exploring over a qualified cheaper route.
    expect(chooseV0([cands[0]!, cands[2]!], m, { rng: () => 0 }).candidateId).toBe("good");
  });

  it("falls back to the best observed success rate when every candidate is known and none qualifies", () => {
    const d = chooseV0(
      [{ id: "a" }, { id: "b" }],
      new Map([["a", stats(20, 12, 0.001)], ["b", stats(20, 17, 0.01)]]),
      { rng: never },
    );
    expect(d).toMatchObject({ candidateId: "b", reason: "best_effort" });
  });
});

describe("seeded randomness", () => {
  it("mulberry32 is deterministic and in [0, 1)", () => {
    const a = mulberry32(42), b = mulberry32(42);
    const xs = Array.from({ length: 100 }, () => a());
    expect(xs).toEqual(Array.from({ length: 100 }, () => b()));
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
  });

  it("sampleBeta has the right mean", () => {
    const rng = mulberry32(7);
    let sum = 0;
    for (let i = 0; i < 20000; i++) sum += sampleBeta(8, 2, rng);
    expect(sum / 20000).toBeCloseTo(0.8, 2);
  });
});

describe("router v1: Thompson sampling with a cost-aware reward", () => {
  it("is deterministic for a seed and never picks a needs_reauthoring candidate", () => {
    const cands = [{ id: "a" }, { id: "b" }, { id: "c", needsReauthoring: true }];
    const m = new Map([["a", stats(10, 9, 0.001)], ["b", stats(10, 5, 0.001)], ["c", stats(100, 100, 0)]]);
    const run = (seed: number) => {
      const rng = mulberry32(seed);
      return Array.from({ length: 50 }, () => chooseV1(cands, m, { rng }).candidateId);
    };
    expect(run(3)).toEqual(run(3));
    expect(run(3)).not.toContain("c");
  });

  it("prefers a cheaper arm of equal reliability once costs are known", () => {
    const rng = mulberry32(11);
    const m = new Map([["cheap", stats(200, 196, 0.001)], ["dear", stats(200, 197, 0.08)]]);
    const picks = Array.from({ length: 200 }, () => chooseV1([{ id: "cheap" }, { id: "dear" }], m, { rng, lambda: 1, costScaleUsd: 0.1 }).candidateId);
    expect(picks.filter((p) => p === "cheap").length).toBeGreaterThan(190);
  });

  it("converges on the best arm in simulation (seeded)", async () => {
    // True values: reward = p - lambda * usd / costScale (lambda 1, scale $0.10).
    //   fetch: 0.60 - 0.001 = 0.599   render: 0.93 - 0.03 = 0.90   residential: 0.99 - 0.30 = 0.69
    const truth: Record<string, { p: number; usd: number }> = {
      fetch: { p: 0.6, usd: 0.0001 }, render: { p: 0.93, usd: 0.003 }, residential: { p: 0.99, usd: 0.03 },
    };
    const store = new MemoryRouteLogStore();
    const rng = mulberry32(2026), world = mulberry32(99);
    const f: RouteFeatures = { host: "sim.test", pathTemplate: "/x/:id", intent: "data", authState: "anonymous", hour: 0 };
    const picks: string[] = [];
    for (let i = 0; i < 3000; i++) {
      const d = await chooseRoute({
        store, tenantId: "t", features: f, candidates: Object.keys(truth).map((id) => ({ id })),
        config: { version: "v1", lambda: 1, costScaleUsd: 0.1, window: 500 }, rng,
      });
      const id = d.candidateId!;
      picks.push(id);
      const ok = world() < truth[id]!.p;
      await recordOutcome(store, "t", { features: f, candidateId: id, outcome: ok ? "success" : "fail", latencyMs: 1, modelUsd: truth[id]!.usd });
    }
    const tail = picks.slice(-1000);
    expect(tail.filter((p) => p === "render").length / tail.length).toBeGreaterThan(0.85);
  });
});

describe("chooseRoute and config", () => {
  it("routes with v0 by default from the log", async () => {
    const store = new MemoryRouteLogStore();
    const f: RouteFeatures = { host: "h.test", pathTemplate: "/", intent: "read", authState: "anonymous", hour: 1 };
    for (let i = 0; i < 10; i++) await recordOutcome(store, "t", { features: f, candidateId: "fetch", outcome: "success", latencyMs: 5 });
    for (let i = 0; i < 10; i++) await recordOutcome(store, "t", { features: f, candidateId: "render", outcome: "success", latencyMs: 5, modelUsd: 0.01 });
    const d = await chooseRoute({ store, tenantId: "t", features: f, candidates: [{ id: "render" }, { id: "fetch" }], rng: never });
    expect(d).toMatchObject({ router: "v0", candidateId: "fetch", reason: "qualified" });
    // Another tenant has no history for the same key.
    const other = await chooseRoute({ store, tenantId: "u", features: f, candidates: [{ id: "render" }, { id: "fetch" }], rng: never });
    expect(other.reason).toBe("explore");
  });

  it("uses capability_memory counts when the log has none for a candidate", async () => {
    const store = new MemoryRouteLogStore();
    const f: RouteFeatures = { host: "h.test", pathTemplate: "/", intent: "read", authState: "anonymous", hour: 1 };
    const d = await chooseRoute({
      store, tenantId: "t", features: f, rng: never,
      candidates: [{ id: "tier:0" }, { id: "tier:2" }],
      priorStats: new Map([["tier:0", stats(30, 20, 0.0001)], ["tier:2", stats(30, 30, 0.002)]]),
    });
    expect(d.candidateId).toBe("tier:2");
  });

  it("reads HYPERCRAWL_ROUTER, HYPERCRAWL_ROUTER_MIN_RUNS and HYPERCRAWL_PROXY_USD_PER_GB", () => {
    expect(routerConfigFromEnv({})).toMatchObject({ version: "v0", minRuns: 10, minSuccessRate: 0.95, usdPerGb: 7 });
    expect(routerConfigFromEnv({ HYPERCRAWL_ROUTER: "v1", HYPERCRAWL_ROUTER_MIN_RUNS: "25", HYPERCRAWL_PROXY_USD_PER_GB: "3.5" }))
      .toMatchObject({ version: "v1", minRuns: 25, usdPerGb: 3.5 });
    expect(() => routerConfigFromEnv({ HYPERCRAWL_ROUTER: "v9" })).toThrow();
  });

  it("chooseRoute applies HYPERCRAWL_ROUTER and HYPERCRAWL_ROUTER_MIN_RUNS from the environment; config overrides it", async () => {
    const store = new MemoryRouteLogStore();
    const f: RouteFeatures = { host: "env.test", pathTemplate: "/", intent: "read", authState: "anonymous", hour: 1 };
    for (let i = 0; i < 5; i++) await recordOutcome(store, "t", { features: f, candidateId: "fetch", outcome: "success", latencyMs: 5 });
    for (let i = 0; i < 10; i++) await recordOutcome(store, "t", { features: f, candidateId: "render", outcome: "success", latencyMs: 5, modelUsd: 0.01 });
    const base = { store, tenantId: "t", features: f, candidates: [{ id: "render" }, { id: "fetch" }], rng: never };
    expect((await chooseRoute({ ...base, env: { HYPERCRAWL_ROUTER: "v1" } })).router).toBe("v1");
    expect((await chooseRoute({ ...base, env: {} })).router).toBe("v0");
    expect((await chooseRoute({ ...base, env: { HYPERCRAWL_ROUTER: "v1" }, config: { version: "v0" } })).router).toBe("v0");
    // fetch has 5/5 runs: below the default bar of 10, enough with MIN_RUNS=5.
    expect((await chooseRoute({ ...base, env: {} })).candidateId).toBe("render");
    expect(await chooseRoute({ ...base, env: { HYPERCRAWL_ROUTER_MIN_RUNS: "5" } })).toMatchObject({ candidateId: "fetch", reason: "qualified" });
  });

  it("chooseRoute reads process.env when no env is passed", async () => {
    const store = new MemoryRouteLogStore();
    const f: RouteFeatures = { host: "penv.test", pathTemplate: "/", intent: "read", authState: "anonymous", hour: 1 };
    const prev = process.env.HYPERCRAWL_ROUTER;
    process.env.HYPERCRAWL_ROUTER = "v1";
    try {
      expect((await chooseRoute({ store, tenantId: "t", features: f, candidates: [{ id: "a" }], rng: never })).router).toBe("v1");
    } finally {
      if (prev === undefined) delete process.env.HYPERCRAWL_ROUTER; else process.env.HYPERCRAWL_ROUTER = prev;
    }
  });

  it("the proxy price does not depend on the other router settings being valid", () => {
    expect(proxyUsdPerGbFromEnv({ HYPERCRAWL_ROUTER: "v9", HYPERCRAWL_PROXY_USD_PER_GB: "3" })).toBe(3);
    expect(proxyUsdPerGbFromEnv({})).toBe(7);
    expect(() => proxyUsdPerGbFromEnv({ HYPERCRAWL_PROXY_USD_PER_GB: "-1" })).toThrow();
  });

  it("recordOutcome prices proxy bytes at HYPERCRAWL_PROXY_USD_PER_GB by default", async () => {
    const store = new MemoryRouteLogStore();
    const f: RouteFeatures = { host: "p.test", pathTemplate: "/", intent: "read", authState: "anonymous", hour: 1 };
    const row = await recordOutcome(store, "t", { features: f, candidateId: "x", outcome: "success", latencyMs: 1, proxyBytes: 1e9 },
      { env: { HYPERCRAWL_PROXY_USD_PER_GB: "2" } });
    expect(row.proxyUsd).toBe(2);
    const explicit = await recordOutcome(store, "t", { features: f, candidateId: "x", outcome: "success", latencyMs: 1, proxyBytes: 1e9 },
      { usdPerGb: 4, env: { HYPERCRAWL_PROXY_USD_PER_GB: "2" } });
    expect(explicit.proxyUsd).toBe(4);
  });
});

describe("a needs_reauthoring flag clears once the candidate is re-authored (review finding 9)", () => {
  const features: RouteFeatures = { host: "board.test", pathTemplate: "/compose", intent: "act", authState: "session", hour: 3 };
  const row = (candidateId: string, outcome: "success" | "fail" | "needs_reauthoring", at: number) => ({
    features, candidateId, outcome, failureKind: outcome === "success" ? null : outcome, latencyMs: 100,
    proxyBytes: 0, proxyUsd: 0, modelUsd: 0, usd: 0.001, at,
  });

  it("a candidate re-authored after its flagged run is eligible again (same id)", async () => {
    const store = new MemoryRouteLogStore();
    await store.append("t", row("board.post", "needs_reauthoring", 1_000));
    const flagged = await chooseRoute({ store, tenantId: "t", features, candidates: [{ id: "board.post" }], env: {} });
    expect(flagged.candidateId).toBeNull();
    for (const version of ["v0", "v1"] as const) {
      const reauthored = await chooseRoute({ store, tenantId: "t", features, candidates: [{ id: "board.post", authoredAt: 2_000 }], env: {}, config: { version } });
      expect(reauthored.candidateId).toBe("board.post");
    }
  });

  it("a flag logged after the current version was authored still excludes it", async () => {
    const store = new MemoryRouteLogStore();
    await store.append("t", row("board.post", "needs_reauthoring", 3_000));
    expect((await chooseRoute({ store, tenantId: "t", features, candidates: [{ id: "board.post", authoredAt: 2_000 }], env: {} })).candidateId).toBeNull();
  });
});
