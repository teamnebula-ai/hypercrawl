import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { analyze } from "./analyze.js";
import { decide, gatePaired, gateReports, renderGate, runGate } from "./gate.js";
import type { ArmName, ArmResult, ExpGold } from "./types.js";

// 10 hosts x 2 pages; data + block tasks (synthetic URLs only).
function mkGold(split: "dev" | "holdout" = "dev"): ExpGold[] {
  const out: ExpGold[] = [];
  for (let h = 0; h < 10; h++) {
    for (let k = 0; k < 2; k++) {
      out.push({
        pageId: `h${h}p${k}`,
        url: `https://host${h}.example.com/p${k}`,
        split,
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

type Mode = "ok" | "wrong" | "silent";
function row(g: ExpGold, round: number, mode: Mode, arm: ArmName = "B-branch"): ArmResult {
  return {
    arm,
    round,
    pageId: g.pageId,
    url: g.url,
    startedAt: "2026-12-13T00:00:00Z",
    blocked: false,
    markdown: null,
    data:
      mode === "ok"
        ? { claimedSuccess: true, payload: "needle" }
        : { claimedSuccess: mode === "wrong", payload: "" },
    fields: null,
    latencyMs: 1,
    browserSeconds: 0,
    bytesFetched: 1,
    path: [],
  };
}

/** Rows for every page, 3 rounds, mode chosen per page. */
function rows(gold: ExpGold[], modeOf: (g: ExpGold) => Mode, arm: ArmName = "B-branch"): ArmResult[] {
  return gold.flatMap((g) => [1, 2, 3].map((r) => row(g, r, modeOf(g), arm)));
}
const hostIdx = (g: ExpGold): number => Number(/host(\d+)/.exec(g.url)![1]);
const opts = { resamples: 2000, seed: 1 };

describe("decide", () => {
  const ok = { diff: 0, lo: -0.02, hi: 0.02 };
  it("passes a null result", () => {
    expect(decide("success", ok, 0.005).failed).toBe(false);
    expect(decide("confidentWrong", ok, 0.005).failed).toBe(false);
  });
  it("(a) fails a provable success drop only when the CI upper bound is below 0", () => {
    expect(decide("success", { diff: -0.05, lo: -0.1, hi: -0.001 }, 0.005).failed).toBe(true);
    expect(decide("success", { diff: -0.05, lo: -0.1, hi: 0.01 }, 0.005).failed).toBe(false);
  });
  it("(b) fails a provable confident-wrong rise: CI lower bound above the margin", () => {
    const r = decide("confidentWrong", { diff: 0.008, lo: 0.006, hi: 0.01 }, 0.005);
    expect(r.failed).toBe(true);
    expect(r.rule).toBe("b");
  });
  it("(c) fails a large unproven confident-wrong rise: point estimate above 2x margin", () => {
    const r = decide("confidentWrong", { diff: 0.012, lo: -0.01, hi: 0.04 }, 0.005);
    expect(r.failed).toBe(true);
    expect(r.rule).toBe("c");
    expect(decide("confidentWrong", { diff: 0.01, lo: -0.01, hi: 0.04 }, 0.005).failed).toBe(false);
  });
  it("a confident-wrong fall never fails; a success rise never fails", () => {
    expect(decide("confidentWrong", { diff: -0.2, lo: -0.3, hi: -0.1 }, 0.005).failed).toBe(false);
    expect(decide("success", { diff: 0.2, lo: 0.1, hi: 0.3 }, 0.005).failed).toBe(false);
  });
  it("NaN statistics (no paired units) fail closed", () => {
    expect(decide("success", { diff: NaN, lo: NaN, hi: NaN }, 0.005).failed).toBe(true);
  });
});

describe("gatePaired", () => {
  const gold = mkGold();
  const base = rows(gold, () => "ok");

  it("identical baseline and current passes with a check per kind and overall", () => {
    const r = gatePaired(gold, base, base, opts);
    expect(r.pass).toBe(true);
    const scopes = new Set(r.checks.map((c) => c.scope));
    expect(scopes).toEqual(new Set(["overall", "block", "data"]));
    expect(r.checks.filter((c) => c.metric === "success")).toHaveLength(3);
    expect(r.checks.filter((c) => c.metric === "confidentWrong")).toHaveLength(3);
    expect(r.checks.every((c) => c.n > 0)).toBe(true);
  });

  it("a provable success drop fails (a)", () => {
    const cur = rows(gold, (g) => (hostIdx(g) < 5 ? "silent" : "ok"));
    const r = gatePaired(gold, base, cur, opts);
    expect(r.pass).toBe(false);
    const c = r.checks.find((x) => x.scope === "data" && x.metric === "success")!;
    expect(c.failed).toBe(true);
    expect(c.rule).toBe("a");
    expect(c.diff).toBeCloseTo(-0.5, 12);
    expect(c.hi).toBeLessThan(0);
  });

  it("a single page turning confident-wrong trips the large-rise rule (c) overall", () => {
    const cur = rows(gold, (g) => (g.pageId === "h0p0" ? "wrong" : "ok"));
    const r = gatePaired(gold, base, cur, opts);
    expect(r.pass).toBe(false);
    const c = r.checks.find((x) => x.scope === "overall" && x.metric === "confidentWrong")!;
    expect(c.failed).toBe(true);
    expect(c.rule).toBe("c");
    expect(c.diff).toBeCloseTo(1 / 40, 12);
    // success also dropped on that page but is not provable with one page.
    expect(r.checks.find((x) => x.scope === "overall" && x.metric === "success")!.failed).toBe(false);
  });

  it("an improvement passes", () => {
    const worse = rows(gold, (g) => (hostIdx(g) < 5 ? "wrong" : "ok"));
    const r = gatePaired(gold, worse, base, opts);
    expect(r.pass).toBe(true);
  });

  it("--tasks restricts the checks", () => {
    const cur = rows(gold, (g) => (hostIdx(g) < 5 ? "silent" : "ok"));
    const r = gatePaired(gold, base, cur, { ...opts, tasks: ["block"] });
    expect(r.pass).toBe(true);
    expect(new Set(r.checks.map((c) => c.scope))).toEqual(new Set(["overall", "block"]));
  });

  it("uses majority of rounds: one bad round of three does not count", () => {
    const cur = base.map((r) => (r.round === 1 ? row(gold.find((g) => g.pageId === r.pageId)!, 1, "wrong") : r));
    expect(gatePaired(gold, base, cur, opts).pass).toBe(true);
  });

  it("ignores other arms and counts pages missing from one side as unpaired", () => {
    const withA = [...base, ...rows(gold, () => "wrong", "A-main")];
    const cur = rows(gold.slice(0, 30), () => "ok");
    const partial = rows(gold.filter((g) => g.pageId !== "h9p1"), () => "ok");
    const r = gatePaired(gold, withA, partial, opts);
    expect(r.pass).toBe(true);
    const c = r.checks.find((x) => x.scope === "data" && x.metric === "success")!;
    expect(c.n).toBe(19);
    expect(c.unpaired).toBe(1);
    expect(cur.length).toBeGreaterThan(0);
  });

  it("fails closed when no units pair up", () => {
    const r = gatePaired(gold, base, [], opts);
    expect(r.pass).toBe(false);
  });

  it("renders every check with numbers", () => {
    const md = renderGate(gatePaired(gold, base, base, opts));
    expect(md).toContain("PASS");
    expect(md).toContain("data");
    expect(md).toMatch(/95% CI/);
    expect(md).toMatch(/\+0\.0 pts/);
  });
});

describe("gateReports", () => {
  const gold = mkGold();
  const mk = (modeOf: (g: ExpGold) => Mode) => analyze(gold, rows(gold, modeOf).concat(rows(gold, () => "ok", "A-main")), opts);
  const good = mk(() => "ok");

  it("passes identical reports", () => {
    const r = gateReports(good, good, {});
    expect(r.pass).toBe(true);
    expect(r.checks.length).toBeGreaterThan(0);
  });

  it("fails a per-task success drop beyond the margin", () => {
    const bad = mk((g) => (g.pageId === "h0p0" ? "silent" : "ok"));
    const r = gateReports(good, bad, {});
    expect(r.pass).toBe(false);
    expect(r.checks.find((c) => c.scope === "data" && c.metric === "success")!.failed).toBe(true);
  });

  it("fails a confident-wrong rise beyond 2x margin", () => {
    const bad = mk((g) => (g.pageId === "h0p0" ? "wrong" : "ok"));
    const r = gateReports(good, bad, {});
    expect(r.checks.find((c) => c.metric === "confidentWrong")!.failed).toBe(true);
  });

  it("refuses reports built from different gold", () => {
    const other = analyze(gold.slice(0, 10), rows(gold.slice(0, 10), () => "ok"), opts);
    expect(() => gateReports(good, other, {})).toThrow(/different gold/);
  });

  it("refuses reports without a B-branch arm", () => {
    const noB = analyze(gold, rows(gold, () => "ok", "A-main"), opts);
    expect(() => gateReports(good, noB, {})).toThrow(/B-branch/);
  });
});

describe("runGate CLI", () => {
  function setup(split: "dev" | "holdout") {
    const root = mkdtempSync(join(tmpdir(), "gate-"));
    const gold = mkGold(split);
    const dirs = { base: join(root, "base"), cur: join(root, "cur"), bad: join(root, "bad") };
    for (const d of Object.values(dirs)) mkdirSync(d);
    const w = (dir: string, rs: ArmResult[]) => writeFileSync(join(dir, "round-1.jsonl"), rs.map((r) => JSON.stringify(r)).join("\n") + "\n");
    w(dirs.base, rows(gold, () => "ok"));
    w(dirs.cur, rows(gold, () => "ok"));
    w(dirs.bad, rows(gold, (g) => (hostIdx(g) < 5 ? "wrong" : "ok")));
    writeFileSync(join(root, "gold.json"), JSON.stringify(gold));
    return { root, dirs, goldPath: join(root, "gold.json"), ledgerPath: join(root, "ledger.json") };
  }
  const live = (s: ReturnType<typeof setup>, cur: string) => ["--baseline-live", s.dirs.base, "--current-live", cur, "--gold", s.goldPath];

  it("exit 0 and markdown on a pass, exit 1 on a regression", () => {
    const s = setup("dev");
    const ok = runGate(live(s, s.dirs.cur), { env: {}, ledgerPath: s.ledgerPath, resamples: 1000 });
    expect(ok.exitCode).toBe(0);
    expect(ok.markdown).toContain("PASS");
    const bad = runGate(live(s, s.dirs.bad), { env: {}, ledgerPath: s.ledgerPath, resamples: 1000 });
    expect(bad.exitCode).toBe(1);
    expect(bad.markdown).toContain("FAIL");
  });

  it("refuses holdout gold without HYPERCRAWL_EXP_HOLDOUT=1 and never touches the ledger", () => {
    const s = setup("holdout");
    expect(() => runGate(live(s, s.dirs.cur), { env: {}, ledgerPath: s.ledgerPath })).toThrow(/sealed/);
    expect(() => readFileSync(s.ledgerPath)).toThrow();
  });

  it("logs the look when holdout is opened", () => {
    const s = setup("holdout");
    const r = runGate(live(s, s.dirs.cur), { env: { HYPERCRAWL_EXP_HOLDOUT: "1" }, ledgerPath: s.ledgerPath, gitSha: "abc", resamples: 500 });
    expect(r.exitCode).toBe(0);
    const ledger = JSON.parse(readFileSync(s.ledgerPath, "utf8"));
    expect(ledger).toHaveLength(1);
    expect(ledger[0].purpose).toMatch(/gate/);
  });

  it("records which holdout the gold belongs to", () => {
    const s = setup("holdout");
    const dir = join(s.root, "holdout2");
    mkdirSync(dir);
    const goldPath = join(dir, "gold.json");
    writeFileSync(goldPath, readFileSync(s.goldPath));
    const args = ["--baseline-live", s.dirs.base, "--current-live", s.dirs.cur, "--gold", goldPath];
    expect(() => runGate(args, { env: {}, ledgerPath: s.ledgerPath })).toThrow(/sealed/);
    runGate(args, { env: { HYPERCRAWL_EXP_HOLDOUT: "1" }, ledgerPath: s.ledgerPath, gitSha: "abc", resamples: 200 });
    const ledger = JSON.parse(readFileSync(s.ledgerPath, "utf8"));
    expect(ledger[0].holdout).toBe("holdout2");
  });

  it("report mode reads report.json files", () => {
    const s = setup("dev");
    const gold = mkGold();
    const mkReport = (name: string, modeOf: (g: ExpGold) => Mode) => {
      const p = join(s.root, `${name}.json`);
      writeFileSync(p, JSON.stringify(analyze(gold, rows(gold, modeOf), opts)));
      return p;
    };
    const b = mkReport("rb", () => "ok");
    const c = mkReport("rc", (g) => (g.pageId === "h0p0" ? "wrong" : "ok"));
    expect(runGate(["--baseline", b, "--current", b], { env: {} }).exitCode).toBe(0);
    expect(runGate(["--baseline", b, "--current", c, "--tasks", "data"], { env: {} }).exitCode).toBe(1);
  });

  it("rejects a bad usage", () => {
    expect(() => runGate([], { env: {} })).toThrow(/usage/);
    expect(() => runGate(["--baseline", "x"], { env: {} })).toThrow(/usage/);
  });
});
