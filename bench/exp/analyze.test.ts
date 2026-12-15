import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { analyze, loadLive, parseTasks, renderMarkdown, runCli } from "./analyze.js";
import type { ArmName, ArmResult, ExpGold } from "./types.js";

// 10 hosts x 2 pages, data task only (plus optional block).
function mkGold(opts: { holdout?: boolean } = {}): ExpGold[] {
  const out: ExpGold[] = [];
  for (let h = 0; h < 10; h++) {
    for (let k = 0; k < 2; k++) {
      out.push({
        pageId: `h${h}p${k}`,
        url: `https://host${h}.example.com/p${k}`,
        split: opts.holdout ? "holdout" : "dev",
        stratum: h < 5 ? "article" : "product",
        labelledHash: "x",
        data: { needle: "NEEDLE", expectSuccess: true },
        block: { blocked: false },
        status: { data: "agreed", block: "agreed", read: "excluded:ambiguous" },
        labellers: ["s", "h"],
      });
    }
  }
  return out;
}

function res(arm: ArmName, round: number, g: ExpGold, o: Partial<ArmResult> & { solve?: boolean; confident?: boolean } = {}): ArmResult {
  const solve = o.solve ?? true;
  const confident = o.confident ?? false;
  return {
    arm,
    round,
    pageId: g.pageId,
    url: g.url,
    startedAt: "2026-12-13T00:00:00Z",
    blocked: false,
    markdown: null,
    data: solve ? { claimedSuccess: true, payload: "needle" } : { claimedSuccess: confident, payload: "" },
    fields: null,
    latencyMs: 100,
    browserSeconds: 0,
    bytesFetched: 1,
    path: [],
    ...o,
  };
}

// A fails every page on hosts 0-4 (confident wrong), B solves everything. 3 rounds.
function mkResults(gold: ExpGold[]): ArmResult[] {
  const rows: ArmResult[] = [];
  for (const g of gold) {
    const hostIdx = Number(/host(\d+)/.exec(g.url)![1]);
    for (const round of [1, 2, 3]) {
      rows.push(res("A-main", round, g, { solve: hostIdx >= 5, confident: true, latencyMs: round * 100, browserSeconds: 1 }));
      rows.push(res("B-branch", round, g, { latencyMs: 50 + round, browserSeconds: 2 }));
    }
  }
  return rows;
}

describe("analyze: H1 / H2", () => {
  const gold = mkGold();
  const report = analyze(gold, mkResults(gold), { resamples: 2000, seed: 1 });

  it("H1: B better than A with CI excluding zero and exact McNemar", () => {
    const h1 = report.h1;
    expect(h1.x).toBe("A-main");
    expect(h1.y).toBe("B-branch");
    // data tasks: 20 units. block tasks: A and B both correct. units total 40, A solves 20+10... compute: data A 10/20, block 20/20
    expect(h1.n).toBe(40);
    expect(h1.diff).toBeCloseTo(10 / 40, 12);
    expect(h1.bOnly).toBe(10);
    expect(h1.xOnly).toBe(0);
    expect(h1.mcnemarP).toBeCloseTo(2 / 1024, 12);
    expect(h1.ci.lo).toBeGreaterThan(0);
    expect(h1.verdict).toBe("better");
  });

  it("H2: confident-wrong rate B vs A, non-inferior when upper CI bound < +0.5 pt", () => {
    const h2 = report.h2;
    expect(h2.rateX).toBeCloseTo(10 / 40, 12); // A confidently wrong on 10 data units
    expect(h2.rateY).toBe(0);
    expect(h2.diff).toBeCloseTo(-10 / 40, 12);
    expect(h2.ci.hi).toBeLessThan(0.005);
    expect(h2.nonInferior).toBe(true);
  });

  it("H2 fails when B is confidently wrong more often", () => {
    const swapped = mkResults(gold).map((r) => ({ ...r, arm: (r.arm === "A-main" ? "B-branch" : "A-main") as ArmName }));
    const r = analyze(gold, swapped, { resamples: 1000, seed: 1 });
    expect(r.h2.nonInferior).toBe(false);
    expect(r.h1.verdict).toBe("worse");
  });

  it("is reproducible with a fixed seed", () => {
    const again = analyze(gold, mkResults(gold), { resamples: 2000, seed: 1 });
    expect(again).toEqual(report);
  });

  it("reports per-arm summaries, latency and browser-seconds", () => {
    const a = report.arms["A-main"]!;
    const b = report.arms["B-branch"]!;
    expect(a.roundsPresent).toEqual([1, 2, 3]);
    expect(a.latency.p50).toBe(200);
    expect(a.latency.p95).toBe(300);
    expect(b.latency.p50).toBe(52);
    expect(a.browserSecondsTotal).toBe(60 * 1);
    expect(b.browserSecondsTotal).toBe(120);
    // solved task-rounds: B = 120 rows * 2 tasks (data+block) = 120 rows each with 2 correct tasks
    expect(b.browserSecondsPerSolvedTask).toBeCloseTo(120 / 120, 12);
    expect(a.errorRate).toBe(0);
  });

  it("per-task and per-stratum tables are marked directional", () => {
    expect(report.perTask.data!.directional).toBe(true);
    expect(report.perTask.data!.cells["B-branch"]!.rate).toBe(1);
    expect(report.perTask.data!.cells["A-main"]!.rate).toBe(0.5);
    expect(report.perStratum.article!.directional).toBe(true);
    expect(report.perStratum.article!.n).toBe(20); // 10 pages x (data+block)
    expect(report.perStratum.product!.cells["A-main"]!.rate).toBe(1);
  });

  it("lists B vs C and A vs C as descriptive comparisons (empty when C absent)", () => {
    expect(report.comparisons.map((c) => `${c.x}->${c.y}`)).toEqual(["C-readability->B-branch", "C-readability->A-main"]);
    expect(report.comparisons[0]!.n).toBe(0);
  });
});

describe("analyze: majority, flakiness, no-signal, errors, rounds", () => {
  const gold = mkGold().slice(0, 4);

  it("majority of rounds and flakiness; tie is not solved", () => {
    const rows: ArmResult[] = [];
    // p0: solved in 2/3 rounds (solved, flaky); p1: 1/3 (not solved, flaky); p2: round 1,2 present: 1/2 tie (not solved)
    const pattern: Record<string, boolean[]> = { h0p0: [true, true, false], h0p1: [true, false, false], h0p0b: [], h1p0: [true, false], h1p1: [true, true, true] };
    for (const g of gold) {
      (pattern[g.pageId] ?? []).forEach((s, i) => rows.push(res("B-branch", i + 1, g, { solve: s, blocked: null })));
    }
    const r = analyze(gold, rows, { resamples: 100, seed: 1 });
    const b = r.arms["B-branch"]!;
    expect(b.perTask.data).toMatchObject({ n: 4, solved: 2 }); // h0p0 + h1p1
    expect(b.flaky).toMatchObject({ units: 4, flaky: 3, rate: 0.75 });
    expect(b.roundsPresent).toEqual([1, 2, 3]);
  });

  it("block no-signal is excluded from the arm's metric and reported", () => {
    const rows = gold.flatMap((g) => [1, 2].map((round) => res("A-main", round, g, { blocked: null })));
    const a = analyze(gold, rows, { resamples: 100, seed: 1 }).arms["A-main"]!;
    expect(a.perTask.block).toMatchObject({ n: 0, noSignalUnits: 4 });
    expect(a.perTask.data!.n).toBe(4);
  });

  it("errors and timeouts count as wrong (not excluded) and are reported separately", () => {
    const rows = [
      res("B-branch", 1, gold[0]!, { error: "navigation timeout 30000ms" }),
      res("B-branch", 1, gold[1]!, { error: "boom" }),
      res("B-branch", 1, gold[2]!),
      res("B-branch", 1, gold[3]!),
    ];
    const b = analyze(gold, rows, { resamples: 100, seed: 1 }).arms["B-branch"]!;
    expect(b.perTask.data).toMatchObject({ n: 4, solved: 2 });
    expect(b.errorRate).toBe(0.5);
    expect(b.timeoutRate).toBe(0.25);
  });

  it("never extrapolates: unpaired units are excluded from comparisons and counted", () => {
    const rows = [res("A-main", 1, gold[0]!), res("B-branch", 1, gold[0]!), res("B-branch", 1, gold[1]!)];
    const r = analyze(gold, rows, { resamples: 100, seed: 1 });
    expect(r.h1.n).toBe(2); // gold[0] data + block
    expect(r.h1.unpaired).toBe(2); // gold[1] data + block present only in B
  });

  it("surfaces cut-short rounds from meta", () => {
    const r = analyze(gold, [res("B-branch", 1, gold[0]!)], {
      resamples: 10,
      seed: 1,
      meta: { 1: { cutShort: true, reason: "time budget" }, 2: { planned: 10, completed: 10 }, 3: { planned: 10, completed: 4 } },
    });
    expect(r.rounds.cutShort).toEqual([1, 3]);
  });
});

describe("analyze: gold coverage", () => {
  it("counts scored, excluded (with reasons) and absent tasks per kind", () => {
    const gold = mkGold();
    gold[0]!.status.data = "excluded:captcha";
    gold[1]!.status.data = "adjudicated";
    const c = analyze(gold, [], { resamples: 10, seed: 1 }).coverage;
    expect(c.pages).toBe(20);
    expect(c.byKind.data).toMatchObject({ scored: 19, excluded: 1, excludedReasons: { "excluded:captcha": 1 } });
    expect(c.byKind.read).toMatchObject({ scored: 0, excluded: 20 });
    expect(c.byKind.extract).toMatchObject({ scored: 0, excluded: 0, absent: 20 });
  });
});

describe("renderMarkdown", () => {
  it("contains the pre-registered sections and plain numbers", () => {
    const gold = mkGold();
    const md = renderMarkdown(analyze(gold, mkResults(gold), { resamples: 500, seed: 1 }));
    for (const h of ["H1", "H2", "directional", "Gold coverage", "Latency", "better"]) expect(md).toContain(h);
  });
});

describe("loadLive + runCli", () => {
  function setup(holdout: boolean) {
    const root = mkdtempSync(join(tmpdir(), "an-"));
    const gold = mkGold({ holdout });
    const live = join(root, "live");
    mkdirSync(live);
    const rows = mkResults(gold);
    writeFileSync(join(live, "round-1.json"), JSON.stringify(rows.filter((r) => r.round === 1)));
    writeFileSync(join(live, "round-2.jsonl"), rows.filter((r) => r.round === 2).map((r) => JSON.stringify(r)).join("\n") + "\n");
    writeFileSync(join(live, "round-1.meta.json"), JSON.stringify({ cutShort: true }));
    writeFileSync(join(root, "gold.json"), JSON.stringify(gold));
    return { root, live, goldPath: join(root, "gold.json"), out: join(root, "out"), ledgerPath: join(root, "ledger.json") };
  }

  it("loads json and jsonl rounds plus meta", () => {
    const s = setup(false);
    const l = loadLive(s.live);
    expect(new Set(l.results.map((r) => r.round))).toEqual(new Set([1, 2]));
    expect(l.meta[1]).toEqual({ cutShort: true });
  });

  it("writes report.md and report.json for dev gold", () => {
    const s = setup(false);
    runCli(["--gold", s.goldPath, "--live", s.live, "--out", s.out], { env: {}, ledgerPath: s.ledgerPath });
    expect(existsSync(join(s.out, "report.md"))).toBe(true);
    const json = JSON.parse(readFileSync(join(s.out, "report.json"), "utf8"));
    expect(json.h1.verdict).toBe("better");
    expect(json.rounds.cutShort).toEqual([1]);
    expect(existsSync(s.ledgerPath)).toBe(false);
  });

  it("refuses holdout gold without --holdout", () => {
    const s = setup(true);
    expect(() => runCli(["--gold", s.goldPath, "--live", s.live, "--out", s.out], { env: {}, ledgerPath: s.ledgerPath })).toThrow(/--holdout/);
  });

  it("--holdout requires the env switch and appends to the ledger", () => {
    const s = setup(true);
    const args = ["--gold", s.goldPath, "--live", s.live, "--out", s.out, "--holdout"];
    expect(() => runCli(args, { env: {}, ledgerPath: s.ledgerPath })).toThrow(/HYPERCRAWL_EXP_HOLDOUT/);
    expect(existsSync(join(s.out, "report.json"))).toBe(false);
    runCli(args, { env: { HYPERCRAWL_EXP_HOLDOUT: "1" }, ledgerPath: s.ledgerPath, gitSha: "abc" });
    expect(JSON.parse(readFileSync(s.ledgerPath, "utf8"))).toHaveLength(1);
    expect(existsSync(join(s.out, "report.json"))).toBe(true);
  });
});

describe("analyze: needle returned (secondary data metric)", () => {
  it("reports per-arm needle-returned rate over expect-success data tasks, majority of rounds", () => {
    const g = mkGold();
    const rows: ArmResult[] = [];
    for (const x of g) {
      for (const round of [1, 2, 3]) {
        // A: no claimed success, but the needle is in its markdown. B: claims success with the needle.
        rows.push(res("A-main", round, x, { solve: false, markdown: "has NEEDLE inside" }));
        rows.push(res("B-branch", round, x, {}));
      }
    }
    const r = analyze(g, rows, { resamples: 200 });
    expect(r.needleReturned["A-main"]).toEqual({ n: 20, returned: 20, rate: 1 });
    expect(r.needleReturned["B-branch"]?.rate).toBe(1);
    expect(r.perTask.data).toBeDefined();
    expect(renderMarkdown(r)).toContain("Needle returned");
  });
});

describe("analyze: task filter (Phase 5 dev finding: live block vs snapshot gold)", () => {
  it("restricts units, H1 and per-task tables to the given task kinds", () => {
    const g = mkGold();
    const rows = mkResults(g);
    const all = analyze(g, rows, { resamples: 200 });
    const dataOnly = analyze(g, rows, { resamples: 200, tasks: ["data"] });
    expect(Object.keys(all.perTask).sort()).toEqual(["block", "data"]);
    expect(Object.keys(dataOnly.perTask)).toEqual(["data"]);
    expect(dataOnly.h1.n).toBe(20);
    expect(dataOnly.settings.tasks).toEqual(["data"]);
  });
  it("runCli accepts --tasks", () => {
    expect(parseTasks("read,data")).toEqual(["read", "data"]);
    expect(() => parseTasks("read,bogus")).toThrow();
  });
});
