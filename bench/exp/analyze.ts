/**
 * Phase 5 experiment analysis (PRD §8-§9). Usage:
 *   npx tsx bench/exp/analyze.ts --gold <gold.json> --live <dir> --out <dir> [--holdout] [--tasks read,data]
 *     [--compare X,Y[;X2,Y2...]]... [--block-scoring browser-readable]
 *
 * --compare picks the paired arms for H1/H2 and the per-task/per-stratum differences: X is the
 * baseline, Y the arm (default A-main,B-branch). The descriptive C-readability comparisons follow Y and X.
 *
 * Several pairs, so one holdout look answers every comparison (one ledger entry, one report):
 *   --compare "A-main,B-branch;A-main,D-variant;D-variant,B-branch"
 * or repeat the flag (--compare A-main,B-branch --compare A-main,D-variant ...). Quote the value:
 * `;` ends a shell command. With several pairs the report has an H1/H2 section per pair, one
 * difference column group per pair in the per-task and per-stratum tables, and report.json gains
 * `pairs` (the first pair stays the top-level h1/h2/bVsA). Holm then runs over every pair's H1
 * plus the descriptive C comparisons (C vs each arm named in a pair). Every pair is validated
 * (known arms, distinct, no duplicates) before the holdout look is logged. With one pair the
 * output is unchanged.
 *
 * --block-scoring browser-readable adds a SECONDARY scoring of the block task (Phase 9 V1; rule in
 * score.ts): gold says blocked, the arm says open, and the arm returned real content counts as right.
 * The primary scoring (strict, the default) is computed and reported exactly as without the flag;
 * report.json gains `secondary` and report.md labels the primary and appends a secondary section.
 *
 * Live dir: round-<n>.json (ArmResult[]) or round-<n>.jsonl (one ArmResult per line), optional
 * round-<n>.meta.json (free-form; `cutShort: true` or completed < planned marks a cut-short round).
 * Missing rounds are never extrapolated: every statistic uses only the rounds present.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { holdoutNameOf, openHoldout } from "./seal.js";
import { BLOCK_SCORINGS, scorePage, TASK_KINDS, type BlockScoring, type PageScore, type TaskScore } from "./score.js";
import { clusterBootstrapDiff, holm, majoritySolved, isFlaky, mcnemarExact, percentile } from "./stats.js";
import type { ArmName, ArmResult, ExpGold, Stratum, TaskKind } from "./types.js";

const ARMS: readonly ArmName[] = ["A-main", "B-branch", "C-readability", "D-variant"];
/** Arms that always get a column in the breakdown tables; others only when they have cells. */
const BASE_COLUMNS: readonly ArmName[] = ["A-main", "B-branch", "C-readability"];
export const DEFAULT_COMPARE: readonly [ArmName, ArmName] = ["A-main", "B-branch"];
export type ArmPair = readonly [ArmName, ArmName];
const NON_INFERIORITY_MARGIN = 0.005;
const SHIP_RULE_MARGIN = -0.01;

type Meta = Record<number, Record<string, unknown>>;

export interface AnalyzeOptions {
  resamples?: number;
  seed?: number;
  meta?: Meta;
  /** Task kinds that form units (H1/H2, breakdowns). Default: all. */
  tasks?: readonly TaskKind[];
  /** [baseline, arm] for H1/H2 and the breakdown differences, or several such pairs (the first is the
   * headline). Default A-main, B-branch. */
  compare?: ArmPair | readonly ArmPair[];
  /** "browser-readable" adds a secondary block scoring next to the (unchanged) strict primary. Default strict only. */
  blockScoring?: BlockScoring;
}

export interface CI {
  lo: number;
  hi: number;
}

export interface Comparison {
  /** Baseline arm; diff = rate(y) - rate(x). */
  x: ArmName;
  y: ArmName;
  metric: "success" | "confidentWrong";
  n: number;
  /** Units present for exactly one of the two arms (excluded). */
  unpaired: number;
  rateX: number;
  rateY: number;
  diff: number;
  ci: CI;
  /** Discordant pairs for exact McNemar: y-only and x-only "event" units. */
  bOnly: number;
  xOnly: number;
  mcnemarP: number;
  mcnemarHolmP?: number;
}

export interface H1 extends Comparison {
  verdict: "better" | "worse" | "no significant difference";
  /** Ship rule (later phases): CI lower bound of the difference > -1 pt. */
  shipRuleLowerBoundOk: boolean;
}

export interface H2 extends Comparison {
  marginPts: number;
  nonInferior: boolean;
}

interface Cell {
  n: number;
  solved: number;
  rate: number;
  noSignalUnits: number;
}

export interface ArmSummary {
  rows: number;
  roundsPresent: number[];
  rowsPerRound: Record<number, number>;
  units: number;
  success: Cell;
  pageSuccess: { pages: number; solved: number; rate: number };
  perTask: Partial<Record<TaskKind, Cell>>;
  confidentWrong: { units: number; rate: number; roundRate: number };
  errorRate: number;
  timeoutRate: number;
  flaky: { units: number; flaky: number; rate: number };
  latency: { p50: number; p95: number };
  browserSecondsTotal: number;
  solvedTaskRounds: number;
  browserSecondsPerSolvedTask: number;
  extractFields: { correct: number; wrong: number; abstained: number };
  boilerplatePresentRate: number;
}

export interface BreakdownTable {
  directional: true;
  /** Units (page-tasks) in the group, any arm. */
  n: number;
  cells: Partial<Record<ArmName, Cell>>;
  /** The compared arm minus its baseline (default B-branch minus A-main), cluster-bootstrap CI over
   * units present for both. The name is kept for report.json compatibility. */
  bVsA: { n: number; diff: number; ci: CI };
}

export interface PairDiff {
  n: number;
  diff: number;
  ci: CI;
}

/** One compared pair when several are given: its H1/H2 and per-task/per-stratum differences. */
export interface PairReport {
  x: ArmName;
  y: ArmName;
  h1: H1;
  h2: H2;
  perTask: Partial<Record<TaskKind, PairDiff>>;
  perStratum: Partial<Record<Stratum, PairDiff>>;
}

export interface Report {
  settings: { resamples: number; seed: number; nonInferiorityMarginPts: number; tasks: TaskKind[] };
  coverage: {
    pages: number;
    byKind: Record<TaskKind, { scored: number; excluded: number; absent: number; excludedReasons: Record<string, number> }>;
  };
  rounds: { cutShort: number[]; meta: Meta };
  arms: Partial<Record<ArmName, ArmSummary>>;
  h1: H1;
  h2: H2;
  /** Present only when several pairs were compared; pairs[0] repeats h1/h2. */
  pairs?: PairReport[];
  comparisons: Comparison[];
  confidentWrongComparisons: Comparison[];
  perTask: Partial<Record<TaskKind, BreakdownTable>>;
  perStratum: Partial<Record<Stratum, BreakdownTable>>;
  /** Secondary data metric: needle in payload or markdown (majority of rounds), over expect-success data tasks. */
  needleReturned: Partial<Record<ArmName, { n: number; returned: number; rate: number }>>;
  notes: string[];
  /** Present only with blockScoring "browser-readable": the same analysis under that block rule. */
  secondary?: SecondaryReport;
}

/** The analysis rerun under a secondary block rule. Everything above it in Report is the primary. */
export interface SecondaryReport {
  blockScoring: BlockScoring;
  rule: string;
  arms: Partial<Record<ArmName, ArmSummary>>;
  h1: H1;
  h2: H2;
  pairs?: PairReport[];
  perTask: Partial<Record<TaskKind, BreakdownTable>>;
  perStratum: Partial<Record<Stratum, BreakdownTable>>;
  /** Per arm, block units: wrong under the primary and right under this rule (majority of rounds);
   * units where gold says blocked, the arm says open and the returned text is challenge text. */
  rescored: Partial<Record<ArmName, { toCorrect: number; challengeText: number }>>;
}

export const BROWSER_READABLE_RULE =
  "Block task, browser-readable rule (secondary): when gold says blocked (a plain HTTP client's capture) and the arm says open, the arm counts as right if its returned markdown is real content: no challenge, denied or interstitial text, not a raw data blob, and at least 300 visible characters (bench/exp/block-text.ts, independent of the product's detectors). If the returned text is challenge text or otherwise not real content, it stays wrong and confidently wrong. Every other case is scored as under the primary rule. No product gain is claimed from this scoring.";

interface Unit {
  key: string;
  pageId: string;
  kind: TaskKind;
  host: string;
  stratum: Stratum;
  /** Per arm: per-round task scores with no-signal rounds removed. */
  byArm: Partial<Record<ArmName, TaskScore[]>>;
  noSignal: Partial<Record<ArmName, boolean>>;
}

const rate = (k: number, n: number): number => (n === 0 ? Number.NaN : k / n);
const isTimeout = (e: string): boolean => /time(d)?[ -]?out|etimedout|deadline|abort/i.test(e);

function majority(unit: Unit, arm: ArmName, metric: "success" | "confidentWrong"): boolean | undefined {
  const rounds = unit.byArm[arm];
  if (!rounds || rounds.length === 0) return undefined;
  return majoritySolved(rounds.map((t) => (metric === "success" ? t.correct : t.confidentWrong)));
}

function compare(units: Unit[], x: ArmName, y: ArmName, metric: "success" | "confidentWrong", o: Required<Pick<AnalyzeOptions, "resamples" | "seed">>): Comparison {
  const paired: { cluster: string; a: number; b: number }[] = [];
  let unpaired = 0;
  let bOnly = 0;
  let xOnly = 0;
  for (const u of units) {
    const a = majority(u, x, metric);
    const b = majority(u, y, metric);
    if (a === undefined && b === undefined) continue;
    if (a === undefined || b === undefined) {
      unpaired++;
      continue;
    }
    paired.push({ cluster: u.host, a: a ? 1 : 0, b: b ? 1 : 0 });
    if (b && !a) bOnly++;
    if (a && !b) xOnly++;
  }
  const bs = clusterBootstrapDiff(paired, o);
  const n = paired.length;
  return {
    x,
    y,
    metric,
    n,
    unpaired,
    rateX: rate(paired.reduce((s, p) => s + p.a, 0), n),
    rateY: rate(paired.reduce((s, p) => s + p.b, 0), n),
    diff: bs.diff,
    ci: { lo: bs.lo, hi: bs.hi },
    bOnly,
    xOnly,
    mcnemarP: mcnemarExact(bOnly, xOnly),
  };
}

function cellFor(units: Unit[], arm: ArmName): Cell {
  let n = 0;
  let solved = 0;
  let noSignalUnits = 0;
  for (const u of units) {
    const m = majority(u, arm, "success");
    if (m === undefined) {
      if (u.noSignal[arm]) noSignalUnits++;
      continue;
    }
    n++;
    if (m) solved++;
  }
  return { n, solved, rate: rate(solved, n), noSignalUnits };
}

function pairDiff(units: Unit[], pair: ArmPair, o: Required<Pick<AnalyzeOptions, "resamples" | "seed">>): PairDiff {
  const c = compare(units, pair[0], pair[1], "success", o);
  return { n: c.n, diff: c.diff, ci: c.ci };
}

function breakdown(units: Unit[], pair: ArmPair, o: Required<Pick<AnalyzeOptions, "resamples" | "seed">>): BreakdownTable {
  const cells: Partial<Record<ArmName, Cell>> = {};
  for (const arm of ARMS) {
    const c = cellFor(units, arm);
    if (c.n > 0 || c.noSignalUnits > 0) cells[arm] = c;
  }
  return { directional: true, n: units.length, cells, bVsA: pairDiff(units, pair, o) };
}

function isPairList(c: ArmPair | readonly ArmPair[]): c is readonly ArmPair[] {
  return Array.isArray(c[0]);
}

function buildCoverage(gold: ExpGold[]): Report["coverage"] {
  const byKind = {} as Report["coverage"]["byKind"];
  for (const kind of TASK_KINDS) {
    const e = { scored: 0, excluded: 0, absent: 0, excludedReasons: {} as Record<string, number> };
    for (const g of gold) {
      const st = g.status[kind];
      if (st === undefined) e.absent++;
      else if (st.startsWith("excluded")) {
        e.excluded++;
        e.excludedReasons[st] = (e.excludedReasons[st] ?? 0) + 1;
      } else if ((st === "agreed" || st === "adjudicated") && g[kind] !== undefined) e.scored++;
      else e.absent++;
    }
    byKind[kind] = e;
  }
  return { pages: gold.length, byKind };
}

export function analyze(gold: ExpGold[], results: ArmResult[], opts: AnalyzeOptions = {}): Report {
  const scoring = opts.blockScoring ?? "strict";
  const primary = analyzeWith(gold, results, opts, "strict");
  if (scoring === "strict") return primary.report;
  const sec = analyzeWith(gold, results, opts, scoring);
  const rescored: SecondaryReport["rescored"] = {};
  const primaryUnits = new Map(primary.units.map((u) => [u.key, u]));
  for (const arm of ARMS) {
    if (!sec.report.arms[arm]) continue;
    let toCorrect = 0;
    let challengeText = 0;
    for (const u of sec.units) {
      if (u.kind !== "block" || !u.byArm[arm]) continue;
      const p = primaryUnits.get(u.key);
      if (p && majority(p, arm, "success") === false && majority(u, arm, "success") === true) toCorrect++;
      if (majoritySolved(u.byArm[arm]!.map((t) => t.returnedText === "challenge"))) challengeText++;
    }
    rescored[arm] = { toCorrect, challengeText };
  }
  const r = sec.report;
  return {
    ...primary.report,
    secondary: {
      blockScoring: scoring,
      rule: BROWSER_READABLE_RULE,
      arms: r.arms,
      h1: r.h1,
      h2: r.h2,
      ...(r.pairs ? { pairs: r.pairs } : {}),
      perTask: r.perTask,
      perStratum: r.perStratum,
      rescored,
    },
  };
}

function analyzeWith(gold: ExpGold[], results: ArmResult[], opts: AnalyzeOptions, blockScoring: BlockScoring): { report: Report; units: Unit[] } {
  const o = { resamples: opts.resamples ?? 10_000, seed: opts.seed ?? 20261213 };
  const kinds: TaskKind[] = [...(opts.tasks ?? TASK_KINDS)];
  const pairs: readonly ArmPair[] = opts.compare === undefined ? [DEFAULT_COMPARE] : isPairList(opts.compare) ? opts.compare : [opts.compare];
  if (pairs.length === 0) throw new Error("compare needs at least one pair");
  const [cx, cy] = pairs[0]!;
  const multi = pairs.length > 1;
  const meta = opts.meta ?? {};
  const goldById = new Map(gold.map((g) => [g.pageId, g]));
  const notes: string[] = [];

  // Score every row; keep the last row if an (arm, round, page) repeats.
  const dedup = new Map<string, ArmResult>();
  let orphan = 0;
  for (const r of results) {
    if (!goldById.has(r.pageId)) {
      orphan++;
      continue;
    }
    dedup.set(`${r.arm}|${r.round}|${r.pageId}`, r);
  }
  if (orphan > 0) notes.push(`${orphan} result rows had no gold entry and were ignored.`);
  if (dedup.size < results.length - orphan) notes.push(`${results.length - orphan - dedup.size} duplicate (arm, round, page) rows: last one kept.`);
  const rows = [...dedup.values()];
  const scored: { row: ArmResult; score: PageScore }[] = rows.map((row) => ({ row, score: scorePage(goldById.get(row.pageId)!, row, { blockScoring }) }));

  // Units: page x task, per arm a list of per-round scores.
  const units = new Map<string, Unit>();
  for (const { score } of scored) {
    for (const kind of kinds) {
      const t = score.tasks[kind];
      if (!t) continue;
      const key = `${score.pageId}|${kind}`;
      let u = units.get(key);
      if (!u) {
        u = { key, pageId: score.pageId, kind, host: score.host, stratum: score.stratum, byArm: {}, noSignal: {} };
        units.set(key, u);
      }
      if (t.noSignal) {
        u.noSignal[score.arm] = true;
        continue;
      }
      (u.byArm[score.arm] ??= []).push(t);
    }
  }
  const unitList = [...units.values()];

  // Per-arm summaries.
  const arms: Report["arms"] = {};
  for (const arm of ARMS) {
    const armRows = scored.filter((s) => s.row.arm === arm);
    if (armRows.length === 0) continue;
    const rowsPerRound: Record<number, number> = {};
    for (const s of armRows) rowsPerRound[s.row.round] = (rowsPerRound[s.row.round] ?? 0) + 1;
    const roundsPresent = Object.keys(rowsPerRound).map(Number).sort((a, b) => a - b);

    const perTask: Partial<Record<TaskKind, Cell>> = {};
    for (const kind of kinds) {
      const ku = unitList.filter((u) => u.kind === kind);
      const c = cellFor(ku, arm);
      if (c.n > 0 || c.noSignalUnits > 0) perTask[kind] = c;
    }

    const own = unitList.filter((u) => u.byArm[arm]);
    const cw = own.filter((u) => majority(u, arm, "confidentWrong")).length;
    let taskRounds = 0;
    let cwRounds = 0;
    let solvedTaskRounds = 0;
    let boilerplateSeen = 0;
    let boilerplatePresent = 0;
    const fieldTotals = { correct: 0, wrong: 0, abstained: 0 };
    for (const { score } of armRows) {
      for (const t of Object.values(score.tasks)) {
        if (!t || t.noSignal) continue;
        taskRounds++;
        if (t.confidentWrong) cwRounds++;
        if (t.correct) solvedTaskRounds++;
        if (t.boilerplatePresent !== undefined) {
          boilerplateSeen++;
          if (t.boilerplatePresent) boilerplatePresent++;
        }
        if (t.fields) {
          fieldTotals.correct += t.fields.correct;
          fieldTotals.wrong += t.fields.wrong;
          fieldTotals.abstained += t.fields.abstained;
        }
      }
    }

    // Page-level success: all scored tasks correct, majority over rounds present.
    const pageRounds = new Map<string, boolean[]>();
    for (const { score } of armRows) {
      if (score.pageSuccess === null) continue;
      const l = pageRounds.get(score.pageId) ?? [];
      l.push(score.pageSuccess);
      pageRounds.set(score.pageId, l);
    }
    const pageSolved = [...pageRounds.values()].filter(majoritySolved).length;

    const flakyUnits = own.map((u) => u.byArm[arm]!.map((t) => t.correct));
    const flakyCount = flakyUnits.filter(isFlaky).length;
    const errs = armRows.filter((s) => s.row.error !== undefined && s.row.error !== "");
    const browserSecondsTotal = armRows.reduce((s, x) => s + x.row.browserSeconds, 0);

    arms[arm] = {
      rows: armRows.length,
      roundsPresent,
      rowsPerRound,
      units: own.length,
      success: cellFor(unitList, arm),
      pageSuccess: { pages: pageRounds.size, solved: pageSolved, rate: rate(pageSolved, pageRounds.size) },
      perTask,
      confidentWrong: { units: cw, rate: rate(cw, own.length), roundRate: rate(cwRounds, taskRounds) },
      errorRate: rate(errs.length, armRows.length),
      timeoutRate: rate(errs.filter((s) => isTimeout(s.row.error!)).length, armRows.length),
      flaky: { units: flakyUnits.length, flaky: flakyCount, rate: rate(flakyCount, flakyUnits.length) },
      latency: {
        p50: percentile(armRows.map((s) => s.row.latencyMs), 50),
        p95: percentile(armRows.map((s) => s.row.latencyMs), 95),
      },
      browserSecondsTotal,
      solvedTaskRounds,
      browserSecondsPerSolvedTask: solvedTaskRounds === 0 ? Number.NaN : browserSecondsTotal / solvedTaskRounds,
      extractFields: fieldTotals,
      boilerplatePresentRate: rate(boilerplatePresent, boilerplateSeen),
    };
  }

  // Hypotheses, one H1/H2 per pair; the first pair is the headline.
  const hyps = pairs.map(([x, y]) => {
    const h1c = compare(unitList, x, y, "success", o);
    const h1: H1 = {
      ...h1c,
      verdict: h1c.n === 0 ? "no significant difference" : h1c.ci.lo > 0 ? "better" : h1c.ci.hi < 0 ? "worse" : "no significant difference",
      shipRuleLowerBoundOk: h1c.ci.lo > SHIP_RULE_MARGIN,
    };
    const h2c = compare(unitList, x, y, "confidentWrong", o);
    const h2: H2 = { ...h2c, marginPts: NON_INFERIORITY_MARGIN * 100, nonInferior: h2c.n > 0 && h2c.ci.hi < NON_INFERIORITY_MARGIN };
    return { h1, h2 };
  });
  const { h1, h2 } = hyps[0]!;

  // Descriptive comparisons vs C: each arm named in a pair, arm before baseline (one pair: cy, cx).
  const descArms: ArmName[] = [];
  for (const [x, y] of pairs) for (const a of [y, x]) if (!descArms.includes(a)) descArms.push(a);
  const comparisons = descArms.map((a) => compare(unitList, "C-readability", a, "success", o));
  const confidentWrongComparisons = descArms.map((a) => compare(unitList, "C-readability", a, "confidentWrong", o));
  // Holm over every pair's H1 plus the descriptive success comparisons (one pair: three tests).
  const adj = holm([...hyps.map((h) => h.h1.mcnemarP), ...comparisons.map((c) => c.mcnemarP)]);
  hyps.forEach((h, i) => (h.h1.mcnemarHolmP = adj[i]));
  comparisons.forEach((c, i) => (c.mcnemarHolmP = adj[hyps.length + i]));

  const perTask: Report["perTask"] = {};
  const taskUnits = new Map<TaskKind, Unit[]>();
  for (const kind of kinds) {
    const ku = unitList.filter((u) => u.kind === kind);
    if (ku.length > 0) {
      taskUnits.set(kind, ku);
      perTask[kind] = breakdown(ku, [cx, cy], o);
    }
  }
  const perStratum: Report["perStratum"] = {};
  const stratumUnits = new Map<Stratum, Unit[]>();
  for (const s of [...new Set(unitList.map((u) => u.stratum))].sort()) {
    const su = unitList.filter((u) => u.stratum === s);
    stratumUnits.set(s, su);
    perStratum[s] = breakdown(su, [cx, cy], o);
  }

  const pairReports: PairReport[] | undefined = multi
    ? pairs.map((p, i) => {
        const pt: PairReport["perTask"] = {};
        for (const [kind, ku] of taskUnits) pt[kind] = i === 0 ? perTask[kind]!.bVsA : pairDiff(ku, p, o);
        const ps: PairReport["perStratum"] = {};
        for (const [st, su] of stratumUnits) ps[st] = i === 0 ? perStratum[st]!.bVsA : pairDiff(su, p, o);
        return { x: p[0], y: p[1], h1: hyps[i]!.h1, h2: hyps[i]!.h2, perTask: pt, perStratum: ps };
      })
    : undefined;

  const cutShort = Object.entries(meta)
    .filter(([, m]) => m.cutShort === true || (typeof m.planned === "number" && typeof m.completed === "number" && m.completed < m.planned))
    .map(([r]) => Number(r))
    .sort((a, b) => a - b);

  const report: Report = {
    settings: { resamples: o.resamples, seed: o.seed, nonInferiorityMarginPts: NON_INFERIORITY_MARGIN * 100, tasks: kinds },
    coverage: buildCoverage(gold),
    rounds: { cutShort, meta },
    arms,
    h1,
    h2,
    ...(pairReports ? { pairs: pairReports } : {}),
    comparisons,
    confidentWrongComparisons,
    perTask,
    perStratum,
    needleReturned: needleReturnedByArm(scored.map((x) => x.score)),
    notes,
  };
  return { report, units: unitList };
}

function needleReturnedByArm(scores: PageScore[]): Report["needleReturned"] {
  const byArmPage = new Map<string, boolean[]>();
  for (const s of scores) {
    const v = s.tasks.data?.needleReturned;
    if (v === undefined) continue;
    const k = `${s.arm}|${s.pageId}`;
    byArmPage.set(k, [...(byArmPage.get(k) ?? []), v]);
  }
  const out: Report["needleReturned"] = {};
  for (const [k, vs] of byArmPage) {
    const arm = k.split("|")[0] as ArmName;
    const cell = (out[arm] ??= { n: 0, returned: 0, rate: 0 });
    cell.n++;
    if (vs.filter(Boolean).length * 2 > vs.length) cell.returned++;
  }
  for (const c of Object.values(out)) if (c) c.rate = c.n === 0 ? 0 : c.returned / c.n;
  return out;
}

// ---------------------------------------------------------------- markdown

const pct = (x: number, d = 1): string => (Number.isFinite(x) ? `${(x * 100).toFixed(d)}%` : "n/a");
const pts = (x: number): string => (Number.isFinite(x) ? `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)} pts` : "n/a");
const num = (x: number, d = 0): string => (Number.isFinite(x) ? x.toFixed(d) : "n/a");
const pv = (p: number | undefined): string => (p === undefined ? "n/a" : p < 0.0001 ? "<0.0001" : p.toFixed(4));
const ci = (c: CI): string => (Number.isFinite(c.lo) ? `[${pts(c.lo)}, ${pts(c.hi)}]` : "n/a");

function cmpRow(c: Comparison): string {
  return `| ${c.x} -> ${c.y} | ${c.n} | ${c.unpaired} | ${pct(c.rateX)} | ${pct(c.rateY)} | ${pts(c.diff)} | ${ci(c.ci)} | ${c.bOnly}/${c.xOnly} | ${pv(c.mcnemarP)} | ${pv(c.mcnemarHolmP)} |`;
}
const CMP_HEAD = "| Comparison (baseline -> arm) | Paired units | Unpaired (excluded) | Baseline | Arm | Difference | 95% CI (host bootstrap) | Arm-only / baseline-only | McNemar p | Holm p |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |";

function cellText(c: Cell | undefined): string {
  if (!c) return "-";
  const ns = c.noSignalUnits > 0 ? ` (+${c.noSignalUnits} no-signal)` : "";
  return `${pct(c.rate)} (${c.solved}/${c.n})${ns}`;
}

/** "B - A" for the default pair: first letter of each arm name. */
const diffLabel = (x: ArmName, y: ArmName): string => `${y[0]} - ${x[0]}`;

interface DiffColumn {
  x: ArmName;
  y: ArmName;
  /** The pair's difference for a group (row name). */
  get: (group: string, t: BreakdownTable) => PairDiff | undefined;
}

function breakdownTable(title: string, tables: Record<string, BreakdownTable | undefined>, diffs: DiffColumn[]): string[] {
  const present = Object.values(tables);
  const cols = ARMS.filter((a) => BASE_COLUMNS.includes(a) || present.some((t) => t?.cells[a]));
  const out = [
    `### ${title} (directional)`,
    "",
    `| Group | Units | ${cols.join(" | ")} | ${diffs.map((d) => `${diffLabel(d.x, d.y)} | 95% CI | Paired n`).join(" | ")} |`,
    `| ${Array(cols.length + 2 + 3 * diffs.length).fill("---").join(" | ")} |`,
  ];
  for (const [name, t] of Object.entries(tables)) {
    if (!t) continue;
    const dcells = diffs.map((d) => {
      const v = d.get(name, t);
      return v ? `${pts(v.diff)} | ${ci(v.ci)} | ${v.n}` : "- | - | -";
    });
    out.push(`| ${name} | ${t.n} | ${cols.map((a) => cellText(t.cells[a])).join(" | ")} | ${dcells.join(" | ")} |`);
  }
  return [...out, ""];
}

function diffColumns(r: Report, part: "perTask" | "perStratum"): DiffColumn[] {
  if (!r.pairs) return [{ x: r.h1.x, y: r.h1.y, get: (_g, t) => t.bVsA }];
  return r.pairs.map((p) => ({ x: p.x, y: p.y, get: (g) => (p[part] as Record<string, PairDiff | undefined>)[g] }));
}

export function renderMarkdown(r: Report): string {
  const L: string[] = ["# Phase 5 experiment report", ""];
  L.push(`Tasks forming units: ${r.settings.tasks.join(", ")}. Bootstrap: ${r.settings.resamples} resamples by host, seed ${r.settings.seed}. A task counts as solved when solved in more than half of the rounds present.`, "");
  if (r.secondary) {
    L.push(`**Primary scoring** (block task: strict, the default; the arm's blocked/open call must equal gold). Every section up to "Secondary scoring" uses it. A secondary scoring under the ${r.secondary.blockScoring} block rule follows at the end.`, "");
  }

  if (r.pairs) {
    L.push(`Compared pairs (baseline -> arm), all from this one analysis: ${r.pairs.map((p) => `${p.x} -> ${p.y}`).join("; ")}. Holm p adjusts over every pair's H1 and the descriptive C comparisons.`, "");
  }
  for (const { h1, h2 } of r.pairs ?? [{ h1: r.h1, h2: r.h2 }]) {
    L.push(`## H1: ${h1.y} vs ${h1.x} (primary: page-task success, majority of rounds)`, "");
    L.push(CMP_HEAD, cmpRow(h1), "");
    L.push(`Verdict: **${h1.verdict}** (claim "better" only if the CI excludes 0). Ship-rule lower bound > -1 pt: ${h1.shipRuleLowerBoundOk ? "yes" : "no"}.`, "");

    L.push(`## H2: confident-wrong rate, ${h2.y} vs ${h2.x}`, "");
    L.push(CMP_HEAD, cmpRow(h2), "");
    L.push(`Non-inferiority margin +${h2.marginPts} pts on the upper CI bound of ${diffLabel(h2.x, h2.y)}: **${h2.nonInferior ? "non-inferior" : "not shown"}** (upper bound ${pts(h2.ci.hi)}).`, "");
  }

  L.push("## Descriptive comparisons vs C-readability (success)", "", CMP_HEAD, ...r.comparisons.map(cmpRow), "");
  L.push("Confident-wrong rate:", "", CMP_HEAD, ...r.confidentWrongComparisons.map(cmpRow), "");

  L.push(...breakdownTable("Per task", r.perTask, diffColumns(r, "perTask")));
  L.push("## Needle returned (secondary data metric, descriptive)", "", "Needle anywhere in the data payload or the markdown, majority of rounds, over data tasks whose gold expects success. Unlike the primary data task, this ignores whether the arm claimed data success.", "", "| Arm | n | Returned | Rate |", "| --- | --- | --- | --- |");
  for (const arm of ARMS) {
    const c = r.needleReturned?.[arm];
    if (c) L.push(`| ${arm} | ${c.n} | ${c.returned} | ${pct(c.rate)} |`);
  }
  L.push("");
  L.push(...breakdownTable("Per stratum", r.perStratum, diffColumns(r, "perStratum")));

  L.push("## Latency, cost, reliability", "");
  L.push("| Arm | Rows | Latency p50 (ms) | Latency p95 (ms) | Browser-seconds | Browser-s per solved task-round | Error rate | Timeout rate | Flaky units | Confident-wrong units | Confident-wrong per task-round |");
  L.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const arm of ARMS) {
    const a = r.arms[arm];
    if (!a) continue;
    L.push(`| ${arm} | ${a.rows} | ${num(a.latency.p50)} | ${num(a.latency.p95)} | ${num(a.browserSecondsTotal, 1)} | ${num(a.browserSecondsPerSolvedTask, 2)} | ${pct(a.errorRate)} | ${pct(a.timeoutRate)} | ${a.flaky.flaky}/${a.flaky.units} (${pct(a.flaky.rate)}) | ${a.confidentWrong.units}/${a.units} (${pct(a.confidentWrong.rate)}) | ${pct(a.confidentWrong.roundRate)} |`);
  }
  L.push("", "Errors and timeouts count as wrong. Latency is over all rows (arm x page x round).", "");

  L.push("## Page-level success and extract", "", "| Arm | Pages (all scored tasks correct) | Extract fields correct / wrong / abstained | Boilerplate present (read) |", "| --- | --- | --- | --- |");
  for (const arm of ARMS) {
    const a = r.arms[arm];
    if (!a) continue;
    L.push(`| ${arm} | ${pct(a.pageSuccess.rate)} (${a.pageSuccess.solved}/${a.pageSuccess.pages}) | ${a.extractFields.correct} / ${a.extractFields.wrong} / ${a.extractFields.abstained} | ${pct(a.boilerplatePresentRate)} |`);
  }
  L.push("");

  L.push("## Rounds present", "");
  for (const arm of ARMS) {
    const a = r.arms[arm];
    if (!a) continue;
    L.push(`- ${arm}: rounds ${a.roundsPresent.join(", ") || "none"}; rows per round ${a.roundsPresent.map((n) => `${n}:${a.rowsPerRound[n]}`).join(", ")}`);
  }
  L.push(r.rounds.cutShort.length ? `- Cut-short rounds (from meta): ${r.rounds.cutShort.join(", ")}` : "- No cut-short rounds recorded in meta.", "");

  L.push("## Gold coverage", "", `Pages in gold: ${r.coverage.pages}`, "", "| Task | Scored | Excluded | No status/body | Exclusion reasons |", "| --- | --- | --- | --- | --- |");
  for (const kind of TASK_KINDS) {
    const c = r.coverage.byKind[kind];
    const reasons = Object.entries(c.excludedReasons).map(([k, v]) => `${k}: ${v}`).join("; ") || "-";
    L.push(`| ${kind} | ${c.scored} | ${c.excluded} | ${c.absent} | ${reasons} |`);
  }
  L.push("");
  if (r.notes.length) L.push("## Notes", "", ...r.notes.map((n) => `- ${n}`), "");
  if (r.secondary) L.push(...renderSecondary(r, r.secondary));
  return L.join("\n");
}

function renderSecondary(r: Report, s: SecondaryReport): string[] {
  const L: string[] = [`## Secondary scoring: ${s.blockScoring} block rule`, "", s.rule, ""];
  L.push("Both scorings side by side (units are page-tasks, majority of rounds; n in brackets):", "");
  L.push("| Arm | Scoring | Overall success | Block task | Confidently wrong | Page success |", "| --- | --- | --- | --- | --- | --- |");
  for (const arm of ARMS) {
    const p = r.arms[arm];
    const q = s.arms[arm];
    if (!p || !q) continue;
    for (const [label, a] of [["primary (strict)", p], [`secondary (${s.blockScoring})`, q]] as const) {
      L.push(`| ${arm} | ${label} | ${cellText(a.success)} | ${cellText(a.perTask.block)} | ${pct(a.confidentWrong.rate)} (${a.confidentWrong.units}/${a.units}) | ${pct(a.pageSuccess.rate)} (${a.pageSuccess.solved}/${a.pageSuccess.pages}) |`);
    }
  }
  L.push("");
  L.push("| Arm | Block units rescored wrong -> right | Gold blocked, arm open, challenge text returned (stay wrong) |", "| --- | --- | --- |");
  for (const arm of ARMS) {
    const c = s.rescored[arm];
    if (c) L.push(`| ${arm} | ${c.toCorrect} | ${c.challengeText} |`);
  }
  L.push("");
  for (const { h1, h2 } of s.pairs ?? [{ h1: s.h1, h2: s.h2 }]) {
    L.push(`### Under the secondary scoring: ${h1.y} vs ${h1.x} (descriptive)`, "", "Success (as H1):", "", CMP_HEAD, cmpRow(h1), "", "Confident-wrong rate (as H2):", "", CMP_HEAD, cmpRow(h2), "");
  }
  const sr = { ...r, ...s, pairs: s.pairs } as Report;
  L.push(...breakdownTable("Per task, secondary scoring", s.perTask, diffColumns(sr, "perTask")));
  return L;
}

// ---------------------------------------------------------------- I/O + CLI

export function loadLive(dir: string): { results: ArmResult[]; meta: Meta } {
  const results: ArmResult[] = [];
  const meta: Meta = {};
  for (const f of readdirSync(dir).sort()) {
    const m = /^round-(\d+)\.(json|jsonl)$/.exec(f);
    const mm = /^round-(\d+)\.meta\.json$/.exec(f);
    if (mm) {
      meta[Number(mm[1])] = JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, unknown>;
    } else if (m) {
      const text = readFileSync(join(dir, f), "utf8");
      const rows: ArmResult[] =
        m[2] === "jsonl"
          ? text.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as ArmResult)
          : (JSON.parse(text) as ArmResult[]);
      results.push(...rows);
    }
  }
  return { results, meta };
}

function loadGold(path: string): ExpGold[] {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as ExpGold[] | { pages: ExpGold[] };
  return Array.isArray(parsed) ? parsed : parsed.pages;
}

function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

export interface CliOptions {
  env?: Record<string, string | undefined>;
  ledgerPath?: string;
  gitSha?: string;
}

export function parseTasks(v: string): TaskKind[] {
  const out = v.split(",").map((x) => x.trim()).filter(Boolean);
  for (const t of out) if (!(TASK_KINDS as readonly string[]).includes(t)) throw new Error(`unknown task kind: ${t}`);
  return out as TaskKind[];
}

export function parseCompare(v: string): [ArmName, ArmName] {
  const out = v.split(",").map((s) => s.trim()).filter(Boolean);
  if (out.length !== 2) throw new Error(`--compare takes two arms, baseline first: X,Y (got "${v}")`);
  for (const a of out) if (!(ARMS as readonly string[]).includes(a)) throw new Error(`unknown arm in --compare: ${a} (expected ${ARMS.join(", ")})`);
  if (out[0] === out[1]) throw new Error("--compare needs two distinct arms");
  return out as [ArmName, ArmName];
}

/** Several pairs: "X,Y;X2,Y2;...". Each pair as parseCompare; no empty or duplicate pairs. */
export function parseComparePairs(v: string): ArmPair[] {
  const segs = v.split(";").map((s) => s.trim());
  const out: ArmPair[] = [];
  for (const seg of segs) {
    if (seg === "") throw new Error(`--compare has an empty pair (got "${v}"); pairs are X,Y separated by ';'`);
    const p = parseCompare(seg);
    if (out.some((q) => q[0] === p[0] && q[1] === p[1])) throw new Error(`--compare lists the pair ${p.join(",")} twice (duplicate)`);
    out.push(p);
  }
  return out;
}

/** Every --compare value (the flag may repeat), joined as one ;-separated list. */
function compareArgs(args: string[]): string | undefined {
  const vals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== "--compare") continue;
    const v = args[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error("--compare needs a value: X,Y[;X2,Y2...]");
    vals.push(v);
  }
  return vals.length ? vals.join(";") : undefined;
}

export function parseBlockScoring(v: string | undefined): BlockScoring {
  if (v === undefined) return "strict";
  if (!(BLOCK_SCORINGS as readonly string[]).includes(v)) throw new Error(`--block-scoring must be one of ${BLOCK_SCORINGS.join(", ")} (got "${v}")`);
  return v as BlockScoring;
}

export function runCli(args: string[], opts: CliOptions = {}): Report {
  const goldPath = argValue(args, "--gold");
  const liveDir = argValue(args, "--live");
  const outDir = argValue(args, "--out");
  if (!goldPath || !liveDir || !outDir) throw new Error("usage: analyze.ts --gold <gold.json> --live <dir> --out <dir> [--holdout] [--tasks ...] [--compare X,Y[;X2,Y2...]]... [--block-scoring browser-readable]");
  const holdout = args.includes("--holdout");
  // Validated before any holdout look is logged.
  const blockScoring = parseBlockScoring(argValue(args, "--block-scoring"));
  const compareArg = compareArgs(args);
  const pairs = compareArg !== undefined ? parseComparePairs(compareArg) : undefined;
  const compare = pairs === undefined ? undefined : pairs.length === 1 ? pairs[0]! : pairs;
  const pairsNote = pairs && pairs.length > 1 ? ` --compare ${pairs.map((p) => p.join(",")).join(";")}` : "";
  const allGold = loadGold(resolve(goldPath));
  const hasHoldout = allGold.some((g) => g.split === "holdout");
  if (hasHoldout && !holdout) throw new Error("Gold contains holdout pages: pass --holdout (requires HYPERCRAWL_EXP_HOLDOUT=1; the look is logged).");
  if (holdout) openHoldout(`analyze ${liveDir}${pairsNote}`, {
      env: opts.env,
      ledgerPath: opts.ledgerPath,
      gitSha: opts.gitSha,
      holdout: holdoutNameOf(resolve(goldPath)) ?? undefined,
    });
  const gold = holdout ? allGold.filter((g) => g.split === "holdout") : allGold;
  const { results, meta } = loadLive(resolve(liveDir));
  const tasksArg = argValue(args, "--tasks");
  const report = analyze(gold, results, {
    meta,
    ...(blockScoring !== "strict" ? { blockScoring } : {}),
    tasks: tasksArg ? parseTasks(tasksArg) : undefined,
    ...(compare ? { compare } : {}),
  });
  mkdirSync(resolve(outDir), { recursive: true });
  writeFileSync(join(resolve(outDir), "report.json"), JSON.stringify(report, null, 2) + "\n");
  writeFileSync(join(resolve(outDir), "report.md"), renderMarkdown(report));
  return report;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const r = runCli(process.argv.slice(2));
    for (const { h1, h2 } of r.pairs ?? [{ h1: r.h1, h2: r.h2 }]) {
      const label = r.pairs ? `${h1.y} vs ${h1.x}: ` : "";
      console.log(`${label}H1 ${h1.verdict}: diff ${pts(h1.diff)} ${ci(h1.ci)}; H2 ${h2.nonInferior ? "non-inferior" : "not shown"}`);
    }
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
