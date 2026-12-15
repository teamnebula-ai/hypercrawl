/**
 * Phase 5 regression gate (PRD §14). Checks that a candidate build's B-branch rows are not worse
 * than a baseline's on the same gold pages. Usage:
 *
 *   npx tsx bench/exp/gate.ts --baseline <report.json> --current <report.json> [--tasks read,data] [--margin-pts 0.5]
 *   npx tsx bench/exp/gate.ts --baseline-live <dir> --current-live <dir> --gold <gold.json> [--tasks ...] [--margin-pts 0.5]
 *
 * Exit 1 on failure, markdown summary on stdout. Paired mode (the second form) is preferred: it scores
 * both row sets per page-task (majority of rounds), pairs them, and bootstraps by host.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadLive, type Report } from "./analyze.js";
import { holdoutNameOf, openHoldout } from "./seal.js";
import { scorePage, TASK_KINDS, type TaskScore } from "./score.js";
import { clusterBootstrapDiff, majoritySolved, mcnemarExact } from "./stats.js";
import type { ArmResult, ExpGold, TaskKind } from "./types.js";

const ARM = "B-branch" as const;
export const DEFAULT_MARGIN_PTS = 0.5;

export type Metric = "success" | "confidentWrong";
export type Rule = "a" | "b" | "c" | "point" | "no-data";

export interface Stat {
  diff: number;
  lo: number;
  hi: number;
}

export interface Decision {
  failed: boolean;
  rule?: Rule;
  reason: string;
}

/**
 * Gate rule on diff = current - baseline (fractions, margin as a fraction).
 *  success:        (a) fail when the CI upper bound is below 0 (provable drop).
 *  confidentWrong: (b) fail when the CI lower bound is above +margin (provable rise);
 *                  (c) fail when the point estimate rises by more than 2x margin (large, unproven).
 * No data (NaN) fails closed.
 */
export function decide(metric: Metric, s: Stat, margin: number): Decision {
  if (!Number.isFinite(s.diff) || !Number.isFinite(s.lo) || !Number.isFinite(s.hi)) {
    return { failed: true, rule: "no-data", reason: "no paired units to compare" };
  }
  if (metric === "success") {
    if (s.hi < 0) return { failed: true, rule: "a", reason: "success dropped provably (CI upper bound < 0)" };
    return { failed: false, reason: "no provable success drop" };
  }
  if (s.lo > margin) return { failed: true, rule: "b", reason: "confident wrong rose provably (CI lower bound > margin)" };
  if (s.diff > 2 * margin) return { failed: true, rule: "c", reason: "confident wrong point estimate rose by more than 2x margin" };
  return { failed: false, reason: "no provable or large confident-wrong rise" };
}

export interface Check {
  scope: "overall" | TaskKind;
  metric: Metric;
  /** Paired units (paired mode) or units in the smaller report (report mode). */
  n: number;
  unpaired: number;
  base: number;
  cur: number;
  diff: number;
  lo?: number;
  hi?: number;
  /** Discordant pairs and exact McNemar p (paired mode, informational). */
  curOnly?: number;
  baseOnly?: number;
  mcnemarP?: number;
  failed: boolean;
  rule?: Rule;
  reason: string;
}

export interface GateResult {
  mode: "paired" | "reports";
  pass: boolean;
  marginPts: number;
  tasks: TaskKind[];
  checks: Check[];
  notes: string[];
}

export interface GateOptions {
  marginPts?: number;
  tasks?: readonly TaskKind[];
  resamples?: number;
  seed?: number;
}

interface Unit {
  host: string;
  kind: TaskKind;
  /** Per-round scores with no-signal rounds removed. */
  rounds: TaskScore[];
}

function hostKey(g: ExpGold): string {
  try {
    return new URL(g.url).hostname.toLowerCase();
  } catch {
    return g.pageId;
  }
}

function buildUnits(gold: ExpGold[], rows: readonly ArmResult[], kinds: readonly TaskKind[]): Map<string, Unit> {
  const goldById = new Map(gold.map((g) => [g.pageId, g]));
  // Last row wins for a repeated (round, page), as in analyze.ts.
  const dedup = new Map<string, ArmResult>();
  for (const r of rows) if (r.arm === ARM && goldById.has(r.pageId)) dedup.set(`${r.round}|${r.pageId}`, r);
  const units = new Map<string, Unit>();
  for (const r of dedup.values()) {
    const g = goldById.get(r.pageId)!;
    const score = scorePage(g, r);
    for (const kind of kinds) {
      const t = score.tasks[kind];
      if (!t || t.noSignal) continue;
      const key = `${r.pageId}|${kind}`;
      const u = units.get(key) ?? { host: score.host, kind, rounds: [] };
      u.rounds.push(t);
      units.set(key, u);
    }
  }
  return units;
}

const majority = (u: Unit | undefined, metric: Metric): boolean | undefined =>
  u === undefined || u.rounds.length === 0 ? undefined : majoritySolved(u.rounds.map((t) => (metric === "success" ? t.correct : t.confidentWrong)));

/** Paired gate: baseline rows vs current rows (both scored against the same gold, B-branch only). */
export function gatePaired(gold: ExpGold[], baseRows: readonly ArmResult[], curRows: readonly ArmResult[], opts: GateOptions = {}): GateResult {
  const marginPts = opts.marginPts ?? DEFAULT_MARGIN_PTS;
  const margin = marginPts / 100;
  const tasks = [...(opts.tasks ?? TASK_KINDS)];
  const base = buildUnits(gold, baseRows, tasks);
  const cur = buildUnits(gold, curRows, tasks);
  const keys = new Set([...base.keys(), ...cur.keys()]);
  const kindsSeen = tasks.filter((k) => [...keys].some((key) => key.endsWith(`|${k}`)));
  const notes: string[] = [];
  const checks: Check[] = [];

  for (const scope of ["overall", ...kindsSeen] as const) {
    for (const metric of ["success", "confidentWrong"] as const) {
      const paired: { cluster: string; a: number; b: number }[] = [];
      let unpaired = 0;
      let curOnly = 0;
      let baseOnly = 0;
      for (const key of keys) {
        const bu = base.get(key);
        const cu = cur.get(key);
        const kind = (bu ?? cu)!.kind;
        if (scope !== "overall" && kind !== scope) continue;
        const a = majority(bu, metric);
        const b = majority(cu, metric);
        if (a === undefined || b === undefined) {
          if (a !== undefined || b !== undefined) unpaired++;
          continue;
        }
        paired.push({ cluster: (bu ?? cu)!.host, a: a ? 1 : 0, b: b ? 1 : 0 });
        if (b && !a) curOnly++;
        if (a && !b) baseOnly++;
      }
      const bs = clusterBootstrapDiff(paired, { resamples: opts.resamples, seed: opts.seed });
      const n = paired.length;
      const d = decide(metric, bs, margin);
      checks.push({
        scope,
        metric,
        n,
        unpaired,
        base: n === 0 ? NaN : paired.reduce((s, p) => s + p.a, 0) / n,
        cur: n === 0 ? NaN : paired.reduce((s, p) => s + p.b, 0) / n,
        diff: bs.diff,
        lo: bs.lo,
        hi: bs.hi,
        curOnly,
        baseOnly,
        mcnemarP: mcnemarExact(curOnly, baseOnly),
        failed: d.failed,
        rule: d.rule,
        reason: d.reason,
      });
    }
  }
  if (checks.some((c) => c.unpaired > 0)) notes.push("Units present in only one of the two row sets are excluded from the paired statistics (reported as unpaired).");
  return { mode: "paired", pass: checks.every((c) => !c.failed), marginPts, tasks, checks, notes };
}

/** Report-mode gate: two analyze.ts report.json files built from the same gold. Point estimates only. */
export function gateReports(baseline: Report, current: Report, opts: GateOptions = {}): GateResult {
  const marginPts = opts.marginPts ?? DEFAULT_MARGIN_PTS;
  const margin = marginPts / 100;
  const b = baseline.arms[ARM];
  const c = current.arms[ARM];
  if (!b || !c) throw new Error(`both reports need a ${ARM} arm`);
  const same =
    baseline.coverage.pages === current.coverage.pages &&
    TASK_KINDS.every((k) => baseline.coverage.byKind[k]?.scored === current.coverage.byKind[k]?.scored);
  if (!same) throw new Error("reports were built from different gold (page or scored-task coverage differs); use paired mode with --gold");
  const tasks = [...(opts.tasks ?? TASK_KINDS)];
  const notes: string[] = ["Report mode compares point estimates (no CI, no pairing); prefer --baseline-live/--current-live/--gold."];
  const checks: Check[] = [];
  const mk = (scope: Check["scope"], metric: Metric, n: number, bv: number, cv: number): void => {
    const diff = cv - bv;
    const fail = metric === "success" ? -diff > 2 * margin : diff > 2 * margin;
    const finite = Number.isFinite(diff);
    checks.push({
      scope,
      metric,
      n,
      unpaired: 0,
      base: bv,
      cur: cv,
      diff,
      failed: !finite || fail,
      rule: !finite ? "no-data" : fail ? "point" : undefined,
      reason: !finite ? "no data" : fail ? `${metric === "success" ? "success dropped" : "confident wrong rose"} by more than 2x margin` : "within 2x margin",
    });
  };
  const allKinds = tasks.length === baseline.settings.tasks.length && tasks.every((t) => baseline.settings.tasks.includes(t)) && tasks.every((t) => current.settings.tasks.includes(t)) && baseline.settings.tasks.length === current.settings.tasks.length;
  if (allKinds) {
    mk("overall", "success", Math.min(b.success.n, c.success.n), b.success.rate, c.success.rate);
    mk("overall", "confidentWrong", Math.min(b.units, c.units), b.confidentWrong.rate, c.confidentWrong.rate);
  } else {
    notes.push("Overall checks skipped: the reports' task sets differ from --tasks (reports only carry whole-run confident-wrong rates).");
  }
  for (const k of tasks) {
    const bc = b.perTask[k];
    const cc = c.perTask[k];
    if (!bc && !cc) continue;
    mk(k, "success", Math.min(bc?.n ?? 0, cc?.n ?? 0), bc?.rate ?? NaN, cc?.rate ?? NaN);
  }
  if (checks.length === 0) throw new Error("no comparable tasks in the reports");
  return { mode: "reports", pass: checks.every((x) => !x.failed), marginPts, tasks, checks, notes };
}

// ---------------------------------------------------------------- markdown

const pts = (x: number): string => (Number.isFinite(x) ? `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)} pts` : "n/a");
const pct = (x: number): string => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : "n/a");
const pv = (p: number | undefined): string => (p === undefined ? "n/a" : p < 0.0001 ? "<0.0001" : p.toFixed(4));

export function renderGate(r: GateResult): string {
  const L: string[] = [];
  L.push(`## Regression gate: ${r.pass ? "PASS" : "FAIL"}`, "");
  L.push(`Mode: ${r.mode}. Arm: ${ARM}. Margin: ${r.marginPts} pts. Tasks: ${r.tasks.join(", ")}. Differences are current minus baseline.`, "");
  L.push(
    "Rules: success fails when the 95% CI upper bound is below 0 (a); confident wrong fails when the CI lower bound is above +margin (b) or the point estimate rises by more than 2x margin (c)." +
      (r.mode === "reports" ? " Report mode has no CI: it fails on a point change beyond 2x margin." : ""),
    "",
  );
  L.push("| Scope | Metric | Result | Paired n | Unpaired | Baseline | Current | Difference | 95% CI (host bootstrap) | Cur-only / base-only | McNemar p | Reason |");
  L.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const c of r.checks) {
    const ci = c.lo === undefined || c.hi === undefined ? "n/a" : `[${pts(c.lo)}, ${pts(c.hi)}]`;
    const disc = c.curOnly === undefined ? "n/a" : `${c.curOnly}/${c.baseOnly}`;
    L.push(
      `| ${c.scope} | ${c.metric} | ${c.failed ? `FAIL (${c.rule})` : "ok"} | ${c.n} | ${c.unpaired} | ${pct(c.base)} | ${pct(c.cur)} | ${pts(c.diff)} | ${ci} | ${disc} | ${pv(c.mcnemarP)} | ${c.reason} |`,
    );
  }
  L.push("");
  const failed = r.checks.filter((c) => c.failed);
  if (failed.length > 0) L.push(`Failed checks: ${failed.map((c) => `${c.scope}/${c.metric} (${c.rule})`).join(", ")}.`, "");
  for (const n of r.notes) L.push(`- ${n}`);
  return L.join("\n") + "\n";
}

// ---------------------------------------------------------------- CLI

function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function loadGold(path: string): ExpGold[] {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as ExpGold[] | { pages: ExpGold[] };
  return Array.isArray(parsed) ? parsed : parsed.pages;
}

export interface RunGateOptions {
  env?: Record<string, string | undefined>;
  ledgerPath?: string;
  gitSha?: string;
  resamples?: number;
  seed?: number;
}

const USAGE =
  "usage: gate.ts --baseline <report.json> --current <report.json> [--tasks read,data] [--margin-pts 0.5]\n" +
  "   or: gate.ts --baseline-live <dir> --current-live <dir> --gold <gold.json> [--tasks ...] [--margin-pts 0.5]";

export function runGate(args: string[], opts: RunGateOptions = {}): { exitCode: 0 | 1; markdown: string; result: GateResult } {
  const tasksArg = argValue(args, "--tasks");
  const tasks = tasksArg ? tasksArg.split(",").map((x) => x.trim()).filter(Boolean) : undefined;
  for (const t of tasks ?? []) if (!(TASK_KINDS as readonly string[]).includes(t)) throw new Error(`unknown task kind: ${t}`);
  const marginArg = argValue(args, "--margin-pts");
  const marginPts = marginArg === undefined ? undefined : Number(marginArg);
  if (marginPts !== undefined && !(Number.isFinite(marginPts) && marginPts >= 0)) throw new Error("--margin-pts must be a non-negative number");
  const g: GateOptions = { marginPts, tasks: tasks as TaskKind[] | undefined, resamples: opts.resamples, seed: opts.seed };

  const baseLive = argValue(args, "--baseline-live");
  const curLive = argValue(args, "--current-live");
  const goldPath = argValue(args, "--gold");
  const baseReport = argValue(args, "--baseline");
  const curReport = argValue(args, "--current");

  let result: GateResult;
  if (baseLive && curLive && goldPath) {
    let gold = loadGold(resolve(goldPath));
    if (gold.some((x) => x.split === "holdout")) {
      // Throws unless HYPERCRAWL_EXP_HOLDOUT=1; otherwise logs the look to the ledger.
      openHoldout(`gate ${curLive} vs ${baseLive}`, {
        env: opts.env,
        ledgerPath: opts.ledgerPath,
        gitSha: opts.gitSha,
        holdout: holdoutNameOf(resolve(goldPath)) ?? undefined,
      });
      gold = gold.filter((x) => x.split === "holdout");
    }
    result = gatePaired(gold, loadLive(resolve(baseLive)).results, loadLive(resolve(curLive)).results, g);
  } else if (baseReport && curReport) {
    const read = (p: string): Report => JSON.parse(readFileSync(resolve(p), "utf8")) as Report;
    result = gateReports(read(baseReport), read(curReport), g);
  } else {
    throw new Error(USAGE);
  }
  const markdown = renderGate(result);
  return { exitCode: result.pass ? 0 : 1, markdown, result };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const r = runGate(process.argv.slice(2));
    process.stdout.write(r.markdown);
    process.exit(r.exitCode);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
