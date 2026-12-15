import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { analyze, loadLive, parseCompare, parseComparePairs, parseTasks, renderMarkdown, runCli } from "./analyze.js";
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

describe("runCli: holdout2", () => {
  it("records holdout2 in the ledger when the gold lives under holdout2/", () => {
    const root = mkdtempSync(join(tmpdir(), "an2-"));
    const gold = mkGold({ holdout: true });
    const live = join(root, "holdout2", "live");
    mkdirSync(live, { recursive: true });
    writeFileSync(join(live, "round-1.jsonl"), mkResults(gold).map((r) => JSON.stringify(r)).join("\n") + "\n");
    const goldPath = join(root, "holdout2", "gold.json");
    writeFileSync(goldPath, JSON.stringify(gold));
    const ledgerPath = join(root, "ledger.json");
    const args = ["--gold", goldPath, "--live", live, "--out", join(root, "out"), "--holdout"];
    expect(() => runCli(args, { env: {}, ledgerPath })).toThrow(/HYPERCRAWL_EXP_HOLDOUT/);
    runCli(args, { env: { HYPERCRAWL_EXP_HOLDOUT: "1" }, ledgerPath, gitSha: "abc" });
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
    expect(ledger).toHaveLength(1);
    expect(ledger[0].holdout).toBe("holdout2");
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

describe("analyze: a fourth HyperCrawl arm (D-variant) and --compare", () => {
  // D solves everything except the data task on hosts 0-2 (6 units); B solves everything.
  function withD(gold: ExpGold[]): ArmResult[] {
    const rows = mkResults(gold);
    for (const g of gold) {
      const hostIdx = Number(/host(\d+)/.exec(g.url)![1]);
      for (const round of [1, 2, 3]) rows.push(res("D-variant", round, g, { solve: hostIdx >= 3, latencyMs: 70, browserSeconds: 3 }));
    }
    return rows;
  }
  const gold = mkGold();

  it("summarises the D arm and lists it in per-task cells; default pair stays B vs A", () => {
    const r = analyze(gold, withD(gold), { resamples: 300, seed: 1 });
    expect(r.arms["D-variant"]!.rows).toBe(60);
    expect(r.arms["D-variant"]!.browserSecondsTotal).toBe(180);
    expect(r.perTask.data!.cells["D-variant"]!.rate).toBeCloseTo(14 / 20, 12);
    expect(r.h1.x).toBe("A-main");
    expect(r.h1.y).toBe("B-branch");
    expect(r.needleReturned["D-variant"]!.n).toBe(20);
    const md = renderMarkdown(r);
    expect(md).toMatch(/\| D-variant \| 60 \|/); // latency table row
    expect(md).toContain("| Group | Units | A-main | B-branch | C-readability | D-variant | B - A |");
  });

  it("compare option pairs any two arms for H1, H2, breakdowns and the descriptive C comparisons", () => {
    const r = analyze(gold, withD(gold), { resamples: 300, seed: 1, compare: ["B-branch", "D-variant"] });
    expect(r.h1.x).toBe("B-branch");
    expect(r.h1.y).toBe("D-variant");
    expect(r.h1.n).toBe(40);
    expect(r.h1.diff).toBeCloseTo(-6 / 40, 12);
    expect(r.h1.xOnly).toBe(6);
    expect(r.h2.x).toBe("B-branch");
    expect(r.h2.y).toBe("D-variant");
    expect(r.perTask.data!.bVsA.diff).toBeCloseTo(-6 / 20, 12);
    expect(r.comparisons.map((c) => `${c.x}->${c.y}`)).toEqual(["C-readability->D-variant", "C-readability->B-branch"]);
    const md = renderMarkdown(r);
    expect(md).toContain("## H1: D-variant vs B-branch");
    expect(md).toContain("## H2: confident-wrong rate, D-variant vs B-branch");
    expect(md).toContain("| D - B |");
  });

  it("default output has no D column or row when there are no D rows", () => {
    const md = renderMarkdown(analyze(gold, mkResults(gold), { resamples: 200, seed: 1 }));
    expect(md).not.toContain("D-variant");
    expect(md).toContain("| Group | Units | A-main | B-branch | C-readability | B - A | 95% CI | Paired n |");
    expect(md).toContain("## H1: B-branch vs A-main");
  });

  it("parseCompare validates two distinct known arms", () => {
    expect(parseCompare("A-main,D-variant")).toEqual(["A-main", "D-variant"]);
    expect(() => parseCompare("A-main")).toThrow(/two/);
    expect(() => parseCompare("A-main,Z")).toThrow(/unknown arm/);
    expect(() => parseCompare("A-main,A-main")).toThrow(/distinct/);
  });

  it("runCli accepts --compare and defaults to A-main,B-branch", () => {
    const root = mkdtempSync(join(tmpdir(), "an-d-"));
    const live = join(root, "live");
    mkdirSync(live);
    writeFileSync(join(live, "round-1.jsonl"), withD(gold).map((r) => JSON.stringify(r)).join("\n") + "\n");
    writeFileSync(join(root, "gold.json"), JSON.stringify(gold));
    const base = ["--gold", join(root, "gold.json"), "--live", live];
    const def = runCli([...base, "--out", join(root, "o1")], { env: {}, ledgerPath: join(root, "l.json") });
    expect([def.h1.x, def.h1.y]).toEqual(["A-main", "B-branch"]);
    const cmp = runCli([...base, "--out", join(root, "o2"), "--compare", "A-main,D-variant"], { env: {}, ledgerPath: join(root, "l.json") });
    expect([cmp.h1.x, cmp.h1.y]).toEqual(["A-main", "D-variant"]);
    expect(readFileSync(join(root, "o2", "report.md"), "utf8")).toContain("## H1: D-variant vs A-main");
    expect(() => runCli([...base, "--out", join(root, "o3"), "--compare", "A-main,nope"], { env: {}, ledgerPath: join(root, "l.json") })).toThrow(/unknown arm/);
  });
});

describe("analyze: several --compare pairs answered by one holdout look", () => {
  // Same fixture as the D-variant block: A fails hosts 0-4, B solves all, D fails hosts 0-2.
  function withD(gold: ExpGold[]): ArmResult[] {
    const rows = mkResults(gold);
    for (const g of gold) {
      const hostIdx = Number(/host(\d+)/.exec(g.url)![1]);
      for (const round of [1, 2, 3]) rows.push(res("D-variant", round, g, { solve: hostIdx >= 3, latencyMs: 70, browserSeconds: 3 }));
    }
    return rows;
  }
  const gold = mkGold();
  const PAIRS = "A-main,B-branch;A-main,D-variant;D-variant,B-branch";
  const pairs: [ArmName, ArmName][] = [
    ["A-main", "B-branch"],
    ["A-main", "D-variant"],
    ["D-variant", "B-branch"],
  ];

  it("parseComparePairs reads ;-separated pairs and rejects bad ones", () => {
    expect(parseComparePairs(PAIRS)).toEqual(pairs);
    expect(parseComparePairs("A-main,D-variant")).toEqual([["A-main", "D-variant"]]);
    expect(() => parseComparePairs("A-main,B-branch;A-main")).toThrow(/two/);
    expect(() => parseComparePairs("A-main,B-branch;A-main,Z")).toThrow(/unknown arm/);
    expect(() => parseComparePairs("A-main,B-branch;D-variant,D-variant")).toThrow(/distinct/);
    expect(() => parseComparePairs("A-main,B-branch;A-main,B-branch")).toThrow(/duplicate/);
    expect(() => parseComparePairs("A-main,B-branch;")).toThrow(/empty/);
    expect(() => parseComparePairs("")).toThrow(/empty/);
  });

  it("each pair gets H1/H2 and per-task/per-stratum differences equal to a single-pair run", () => {
    const multi = analyze(gold, withD(gold), { resamples: 300, seed: 1, compare: pairs });
    expect(multi.pairs).toHaveLength(3);
    for (const [i, p] of pairs.entries()) {
      const single = analyze(gold, withD(gold), { resamples: 300, seed: 1, compare: p });
      const got = multi.pairs![i]!;
      expect([got.x, got.y]).toEqual(p);
      for (const k of ["n", "diff", "ci", "bOnly", "xOnly", "mcnemarP", "verdict", "shipRuleLowerBoundOk"] as const) expect(got.h1[k]).toEqual(single.h1[k]);
      for (const k of ["n", "diff", "ci", "nonInferior"] as const) expect(got.h2[k]).toEqual(single.h2[k]);
      expect(got.perTask.data).toEqual(single.perTask.data!.bVsA);
      expect(got.perStratum.article).toEqual(single.perStratum.article!.bVsA);
      expect(got.perStratum.product).toEqual(single.perStratum.product!.bVsA);
    }
    // The first pair stays the headline h1/h2 and bVsA.
    expect([multi.h1.x, multi.h1.y]).toEqual(["A-main", "B-branch"]);
    expect(multi.perTask.data!.bVsA).toEqual(multi.pairs![0]!.perTask.data);
    // Holm runs over every pair's H1 plus the descriptive comparisons.
    for (const p of multi.pairs!) expect(p.h1.mcnemarHolmP).toBeGreaterThanOrEqual(p.h1.mcnemarP);
  });

  it("the report has an H1/H2 section per pair and difference columns per pair", () => {
    const md = renderMarkdown(analyze(gold, withD(gold), { resamples: 300, seed: 1, compare: pairs }));
    for (const h of ["## H1: B-branch vs A-main", "## H1: D-variant vs A-main", "## H1: B-branch vs D-variant"]) expect(md).toContain(h);
    for (const h of ["## H2: confident-wrong rate, B-branch vs A-main", "## H2: confident-wrong rate, D-variant vs A-main", "## H2: confident-wrong rate, B-branch vs D-variant"]) expect(md).toContain(h);
    expect(md).toContain("| Group | Units | A-main | B-branch | C-readability | D-variant | B - A | 95% CI | Paired n | D - A | 95% CI | Paired n | B - D | 95% CI | Paired n |");
    expect(md.match(/### Per task \(directional\)/g)).toHaveLength(1);
    expect(md.match(/### Per stratum \(directional\)/g)).toHaveLength(1);
  });

  it("a single pair (default or given) leaves report.json and report.md byte-identical", () => {
    const root = mkdtempSync(join(tmpdir(), "an-m-"));
    const live = join(root, "live");
    mkdirSync(live);
    writeFileSync(join(live, "round-1.jsonl"), mkResults(gold).map((r) => JSON.stringify(r)).join("\n") + "\n");
    writeFileSync(join(root, "gold.json"), JSON.stringify(gold));
    const base = ["--gold", join(root, "gold.json"), "--live", live];
    runCli([...base, "--out", join(root, "o1")], { env: {}, ledgerPath: join(root, "l.json") });
    runCli([...base, "--out", join(root, "o2"), "--compare", "A-main,B-branch"], { env: {}, ledgerPath: join(root, "l.json") });
    const golden = readFileSync(new URL("./fixtures/analyze-default.golden.md", import.meta.url), "utf8");
    expect(readFileSync(join(root, "o1", "report.md"), "utf8")).toBe(golden);
    expect(readFileSync(join(root, "o2", "report.md"), "utf8")).toBe(golden);
    const j1 = readFileSync(join(root, "o1", "report.json"), "utf8");
    expect(readFileSync(join(root, "o2", "report.json"), "utf8")).toBe(j1);
    expect(JSON.parse(j1).pairs).toBeUndefined();
  });

  function holdoutSetup() {
    const root = mkdtempSync(join(tmpdir(), "an-mh-"));
    const hg = mkGold({ holdout: true });
    const live = join(root, "live");
    mkdirSync(live);
    writeFileSync(join(live, "round-1.jsonl"), withD(hg).map((r) => JSON.stringify(r)).join("\n") + "\n");
    writeFileSync(join(root, "gold.json"), JSON.stringify(hg));
    return { root, base: ["--gold", join(root, "gold.json"), "--live", live, "--out", join(root, "out"), "--holdout"], ledgerPath: join(root, "ledger.json") };
  }

  it("one --holdout invocation with several pairs writes one ledger entry and one report", () => {
    const s = holdoutSetup();
    const r = runCli([...s.base, "--compare", PAIRS], { env: { HYPERCRAWL_EXP_HOLDOUT: "1" }, ledgerPath: s.ledgerPath, gitSha: "abc" });
    expect(JSON.parse(readFileSync(s.ledgerPath, "utf8"))).toHaveLength(1);
    expect(r.pairs!.map((p) => `${p.x},${p.y}`)).toEqual(PAIRS.split(";"));
    const json = JSON.parse(readFileSync(join(s.root, "out", "report.json"), "utf8"));
    expect(json.pairs).toHaveLength(3);
  });

  it("a repeated --compare flag adds pairs", () => {
    const s = holdoutSetup();
    const r = runCli([...s.base, "--compare", "A-main,B-branch", "--compare", "A-main,D-variant;D-variant,B-branch"], {
      env: { HYPERCRAWL_EXP_HOLDOUT: "1" },
      ledgerPath: s.ledgerPath,
      gitSha: "abc",
    });
    expect(r.pairs!.map((p) => `${p.x},${p.y}`)).toEqual(PAIRS.split(";"));
    expect(JSON.parse(readFileSync(s.ledgerPath, "utf8"))).toHaveLength(1);
  });

  it("bad pairs are rejected before any ledger write", () => {
    for (const bad of ["A-main,B-branch;A-main,nope", "A-main,B-branch;A-main,B-branch", "A-main,B-branch;B-branch,B-branch", "A-main,B-branch;"]) {
      const s = holdoutSetup();
      expect(() => runCli([...s.base, "--compare", bad], { env: { HYPERCRAWL_EXP_HOLDOUT: "1" }, ledgerPath: s.ledgerPath, gitSha: "abc" })).toThrow();
      expect(existsSync(s.ledgerPath)).toBe(false);
      expect(existsSync(join(s.root, "out"))).toBe(false);
    }
    const s = holdoutSetup();
    expect(() => runCli([...s.base, "--compare"], { env: { HYPERCRAWL_EXP_HOLDOUT: "1" }, ledgerPath: s.ledgerPath, gitSha: "abc" })).toThrow();
    expect(existsSync(s.ledgerPath)).toBe(false);
  });
});

describe("analyze: browser-readable block scoring (secondary, Phase 9 V1)", () => {
  const REAL = [
    "# A real page",
    "",
    "This page has a heading and several sentences of ordinary text, the kind a browser shows once a page has loaded properly.",
    "It talks about products, opening hours and delivery options, and it links to other sections of the same site for more.",
    "Nothing here asks the reader to prove they are a person, and nothing here is an error message or a denial of access.",
  ].join("\n");
  const CHALLENGE = "# Just a moment...\n\nChecking your browser before accessing the site.";

  // Hosts 0-4: gold says blocked (a plain-client capture). B says open and returns real text on
  // hosts 0-3, challenge text on host 4. A says blocked everywhere it is blocked.
  function setup() {
    const gold = mkGold().map((g) => (Number(/host(\d+)/.exec(g.url)![1]) < 5 ? { ...g, block: { blocked: true } } : g));
    const rows: ArmResult[] = [];
    for (const g of gold) {
      const h = Number(/host(\d+)/.exec(g.url)![1]);
      for (const round of [1, 2, 3]) {
        rows.push(res("A-main", round, g, { blocked: h < 5 }));
        rows.push(res("B-branch", round, g, { blocked: false, markdown: h < 4 ? REAL : h === 4 ? CHALLENGE : REAL }));
      }
    }
    return { gold, rows };
  }

  it("without the option the report has no secondary section and is unchanged", () => {
    const { gold, rows } = setup();
    const r = analyze(gold, rows, { resamples: 200 });
    expect(r).not.toHaveProperty("secondary");
    expect(renderMarkdown(r)).not.toMatch(/browser-readable/i);
  });

  it("with the option the primary report is unchanged and the secondary is added", () => {
    const { gold, rows } = setup();
    const primary = analyze(gold, rows, { resamples: 200 });
    const both = analyze(gold, rows, { resamples: 200, blockScoring: "browser-readable" });
    const { secondary, ...rest } = both;
    expect(rest).toEqual(primary);
    expect(secondary!.blockScoring).toBe("browser-readable");
    // Primary: B wrong on the 10 gold-blocked block units. Secondary: right on the 8 with real text.
    expect(primary.arms["B-branch"]!.perTask.block).toMatchObject({ n: 20, solved: 10 });
    expect(secondary!.arms["B-branch"]!.perTask.block).toMatchObject({ n: 20, solved: 18 });
    expect(secondary!.arms["B-branch"]!.confidentWrong.units).toBe(2);
    expect(secondary!.arms["A-main"]!.perTask.block).toEqual(primary.arms["A-main"]!.perTask.block);
    expect(secondary!.rescored["B-branch"]).toEqual({ toCorrect: 8, challengeText: 2 });
  });

  it("markdown shows both scorings, primary first, each labelled", () => {
    const { gold, rows } = setup();
    const md = renderMarkdown(analyze(gold, rows, { resamples: 200, blockScoring: "browser-readable" }));
    const p = md.indexOf("Primary scoring");
    const s = md.indexOf("## Secondary scoring: browser-readable block rule");
    expect(p).toBeGreaterThanOrEqual(0);
    expect(s).toBeGreaterThan(p);
    expect(md.slice(s)).toMatch(/\| B-branch \| .*\| .*\|/);
  });

  it("runCli: --block-scoring browser-readable writes both; an unknown rule is refused", () => {
    const root = mkdtempSync(join(tmpdir(), "an-br-"));
    const { gold, rows } = setup();
    const live = join(root, "live");
    mkdirSync(live);
    writeFileSync(join(live, "round-1.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    writeFileSync(join(root, "gold.json"), JSON.stringify(gold));
    const base = ["--gold", join(root, "gold.json"), "--live", live, "--out", join(root, "out")];
    runCli([...base, "--block-scoring", "browser-readable"], { env: {} });
    const json = JSON.parse(readFileSync(join(root, "out", "report.json"), "utf8"));
    expect(json.secondary.blockScoring).toBe("browser-readable");
    expect(readFileSync(join(root, "out", "report.md"), "utf8")).toContain("Secondary scoring");
    expect(() => runCli([...base, "--block-scoring", "lenient"], { env: {} })).toThrow(/block-scoring/);
  });
});
