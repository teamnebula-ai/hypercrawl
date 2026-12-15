import { describe, expect, it } from "vitest";
import { parseRouterRoundsArgs, renderRouterRounds, routerArmEnvs, summariseRouterRounds } from "./router-rounds.js";
import type { ArmResult, ExpGold } from "./types.js";

function gold(pageId: string, host: string): ExpGold {
  return {
    pageId, url: `https://${host}/p/${pageId}`, split: "dev", stratum: "article", labelledHash: "h",
    read: { key: ["alpha beta gamma"] }, data: { needle: "needle-1", expectSuccess: true },
    status: { read: "agreed", data: "agreed" }, labellers: ["x", "y"],
  };
}

function row(arm: "A-main" | "B-branch", round: number, g: ExpGold, o: { read: boolean; data: boolean; ms: number; browser: number }): ArmResult {
  return {
    arm, round, pageId: g.pageId, url: g.url, startedAt: "2026-12-14T00:00:00Z", blocked: false,
    markdown: o.read ? "intro alpha beta gamma outro" : "something else entirely",
    data: { claimedSuccess: true, payload: o.data ? "x needle-1 y" : "nothing" },
    fields: null, latencyMs: o.ms, browserSeconds: o.browser, bytesFetched: 0, path: [],
  };
}

describe("parseRouterRoundsArgs", () => {
  it("defaults to 3 rounds and HYPERCRAWL_ROUTER=1 on the router-on arm", () => {
    const a = parseRouterRoundsArgs(["--gold", "/d/dev/gold.json", "--out", "/o", "--root", "/c"]);
    expect(a).toMatchObject({ gold: "/d/dev/gold.json", out: "/o", root: "/c", rounds: 3, routerEnv: { HYPERCRAWL_ROUTER: "1" } });
    const b = parseRouterRoundsArgs(["--gold", "/g.json", "--out", "/o", "--root", "/c", "--rounds", "1", "--router-env", "HYPERCRAWL_ROUTER=v1", "--router-env", "HYPERCRAWL_ROUTER_MIN_RUNS=3"]);
    expect(b).toMatchObject({ rounds: 1, routerEnv: { HYPERCRAWL_ROUTER: "v1", HYPERCRAWL_ROUTER_MIN_RUNS: "3" } });
  });

  it("refuses holdout data and bad arguments", () => {
    expect(() => parseRouterRoundsArgs(["--gold", "/x/holdout2/gold.json", "--out", "/o", "--root", "/c"])).toThrow(/dev/);
    expect(() => parseRouterRoundsArgs(["--gold", "/g.json", "--out", "/x/holdout/live", "--root", "/c"])).toThrow(/dev/);
    expect(() => parseRouterRoundsArgs(["--gold", "/g.json", "--out", "/o", "--root", "/c", "--rounds", "0"])).toThrow();
    expect(() => parseRouterRoundsArgs(["--gold", "/g.json", "--out", "/o", "--root", "/c", "--router-env", "NOEQUALS"])).toThrow();
    expect(() => parseRouterRoundsArgs(["--out", "/o", "--root", "/c"])).toThrow(/--gold/);
  });
});

describe("routerArmEnvs", () => {
  it("strips every router setting from the off arm and adds the flag to the on arm only", () => {
    const base = { PATH: "/bin", HYPERCRAWL_ROUTER: "v1", HYPERCRAWL_ROUTER_MIN_RUNS: "5", HYPERCRAWL_ROUTER_LOG: "memory" };
    const { off, on } = routerArmEnvs(base, { HYPERCRAWL_ROUTER: "1" });
    expect(off).toEqual({ PATH: "/bin" });
    expect(on).toEqual({ PATH: "/bin", HYPERCRAWL_ROUTER: "1" });
  });
});

describe("summariseRouterRounds", () => {
  const g = [gold("p1", "a.example"), gold("p2", "a.example"), gold("p3", "b.example"), gold("p4", "c.example")];
  const rounds = new Map<number, ArmResult[]>([
    [1, [
      ...g.map((p) => row("A-main", 1, p, { read: true, data: p.pageId !== "p4", ms: 1000, browser: p.pageId === "p1" ? 2 : 0 })),
      ...g.map((p) => row("B-branch", 1, p, { read: true, data: true, ms: 800, browser: 0 })),
    ]],
    [2, [
      ...g.map((p) => row("A-main", 2, p, { read: p.pageId !== "p3", data: true, ms: 1000, browser: 0 })),
      ...g.map((p) => row("B-branch", 2, p, { read: true, data: true, ms: 1200, browser: 0 })),
    ]],
  ]);
  const s = summariseRouterRounds(g, rounds, { resamples: 200, seed: 1 });

  it("compares off (A) and on (B) per round and pooled, paired by page and task", () => {
    expect(s.rounds.map((r) => r.round)).toEqual([1, 2]);
    const r1 = s.rounds[0]!.checks.find((c) => c.scope === "data" && c.metric === "success")!;
    expect(r1).toMatchObject({ n: 4, off: 0.75, on: 1, onOnly: 1, offOnly: 0 });
    expect(r1.diff).toBeCloseTo(0.25);
    const pooled = s.pooled.checks.find((c) => c.scope === "overall" && c.metric === "success")!;
    // 4 pages x 2 tasks x 2 rounds; one data and one read unit flip to the on arm.
    expect(pooled.n).toBe(16);
    expect(pooled.diff).toBeCloseTo(2 / 16);
    expect(pooled.clusters).toBe(3);
    expect(pooled.lo).toBeLessThanOrEqual(pooled.diff);
    expect(pooled.hi).toBeGreaterThanOrEqual(pooled.diff);
  });

  it("reports latency and browser use per page with host-bootstrap CIs", () => {
    const lat1 = s.rounds[0]!.checks.find((c) => c.metric === "latencyMs")!;
    expect(lat1).toMatchObject({ scope: "page", n: 4, off: 1000, on: 800, offMedian: 1000, onMedian: 800 });
    expect(lat1.diff).toBeCloseTo(-200);
    const share = s.rounds[0]!.checks.find((c) => c.metric === "browserShare")!;
    expect(share).toMatchObject({ off: 0.25, on: 0 });
    const latPooled = s.pooled.checks.find((c) => c.metric === "latencyMs")!;
    expect(latPooled.n).toBe(8);
    expect(latPooled.diff).toBeCloseTo(0);
  });

  it("renders every round and the pooled table with n", () => {
    const md = renderRouterRounds(s, { rounds: 2, routerEnv: { HYPERCRAWL_ROUTER: "1" } });
    expect(md).toMatch(/Round 1/);
    expect(md).toMatch(/Round 2/);
    expect(md).toMatch(/Pooled/);
    expect(md).toMatch(/HYPERCRAWL_ROUTER=1/);
    expect(md).toMatch(/\| 16 \|/);
  });
});
