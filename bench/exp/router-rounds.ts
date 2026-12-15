/**
 * Multi-round router benchmark (Phase 9 C1): the same checkout run with the router off (A-main)
 * and on (B-branch, HYPERCRAWL_ROUTER=1 by default) over the dev gold for N rounds. Bench only.
 *
 *   npx tsx bench/exp/router-rounds.ts --gold <dev gold.json> --out <dir> [--root <checkout>]
 *     [--rounds 3] [--router-env KEY=VALUE]... [--db-off <url>] [--db-on <url>]
 *     [--concurrency 6] [--limit n] [--timeout-ms 90000] [--analyze-only]
 *
 * Each arm keeps its own database across rounds, so the router-on arm's request log (and so its
 * per-host routes) builds up from round to round, as it would on a server. Rounds use the live
 * runner (live-run.ts runRound: both arms back to back per page, hosts spaced), so rounds are
 * resumable. Reported per round and pooled over rounds (units: page x task x round for read and
 * data success / confident-wrong; page x round for latency and browser use), each as on - off
 * with a 95% host-cluster bootstrap CI (stats.ts clusterBootstrapDiff). Dev data only: a gold or
 * output path under a holdout directory is refused.
 *
 * The flag must do something in the checkout given by --root; on a checkout whose router only
 * logs, the two arms run the same code and differ only by noise.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs as nodeParseArgs } from "node:util";
import { makeMcpArm } from "./arms.js";
import { chromiumVersion, loadGold, runRound } from "./live-run.js";
import { openMcpSession } from "./mcp-session.js";
import { scorePage } from "./score.js";
import { clusterBootstrapDiff, mcnemarExact, percentile } from "./stats.js";
import type { ArmResult, ExpGold, TaskKind } from "./types.js";

type Env = Record<string, string | undefined>;

export interface RouterRoundsArgs {
  gold: string;
  out: string;
  root: string;
  rounds: number;
  routerEnv: Record<string, string>;
  dbOff: string;
  dbOn: string;
  concurrency: number;
  limit?: number;
  timeoutMs?: number;
  analyzeOnly: boolean;
}

const HOLDOUT_PATH = /(^|[\\/])holdout[^\\/]*([\\/]|$)/i;
const OFF = "A-main" as const;
const ON = "B-branch" as const;
const TASKS = ["read", "data"] as const satisfies readonly TaskKind[];

export function parseRouterRoundsArgs(argv: string[], defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..")): RouterRoundsArgs {
  const { values } = nodeParseArgs({
    args: argv,
    options: {
      gold: { type: "string" }, out: { type: "string" }, root: { type: "string" }, rounds: { type: "string" },
      "router-env": { type: "string", multiple: true }, "db-off": { type: "string" }, "db-on": { type: "string" },
      concurrency: { type: "string" }, limit: { type: "string" }, "timeout-ms": { type: "string" },
      "analyze-only": { type: "boolean" },
    },
  });
  for (const k of ["gold", "out"] as const) if (!values[k]) throw new Error(`--${k} is required`);
  for (const p of [values.gold!, values.out!]) {
    if (HOLDOUT_PATH.test(p)) throw new Error(`router-rounds runs on dev data only; refusing ${p}`);
  }
  const posInt = (v: string | undefined, name: string, def?: number): number | undefined => {
    if (v === undefined) return def;
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`--${name} must be a positive integer`);
    return n;
  };
  const routerEnv: Record<string, string> = {};
  for (const kv of values["router-env"] ?? ["HYPERCRAWL_ROUTER=1"]) {
    const i = kv.indexOf("=");
    if (i <= 0) throw new Error(`--router-env takes KEY=VALUE (got "${kv}")`);
    routerEnv[kv.slice(0, i)] = kv.slice(i + 1);
  }
  const limit = posInt(values.limit, "limit");
  const timeoutMs = posInt(values["timeout-ms"], "timeout-ms");
  return {
    gold: values.gold!, out: values.out!, root: values.root ?? defaultRoot,
    rounds: posInt(values.rounds, "rounds", 3)!,
    routerEnv,
    dbOff: values["db-off"] ?? "postgres://hc@127.0.0.1:54329/router_off",
    dbOn: values["db-on"] ?? "postgres://hc@127.0.0.1:54329/router_on",
    concurrency: posInt(values.concurrency, "concurrency", 6)!,
    ...(limit !== undefined ? { limit } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    analyzeOnly: values["analyze-only"] === true,
  };
}

/** Off: no router setting at all (today's default). On: the same env plus the router settings. */
export function routerArmEnvs(base: Env, routerEnv: Record<string, string>): { off: Env; on: Env } {
  const off: Env = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || /^HYPERCRAWL_ROUTER/.test(k) || k in routerEnv) continue;
    off[k] = v;
  }
  return { off, on: { ...off, ...routerEnv } };
}

/* ------------------------------------------------------------------------------------------- */
/* Analysis                                                                                    */
/* ------------------------------------------------------------------------------------------- */

export type RouterMetric = "success" | "confidentWrong" | "latencyMs" | "browserShare" | "browserSeconds";

export interface RouterCheck {
  scope: "overall" | "read" | "data" | "page";
  metric: RouterMetric;
  /** Paired units. */
  n: number;
  /** Units seen for only one arm (excluded). */
  unpaired: number;
  clusters: number;
  off: number;
  on: number;
  /** on - off (fractions for rates, ms or seconds otherwise), with its 95% host-bootstrap CI. */
  diff: number;
  lo: number;
  hi: number;
  /** Binary metrics: units only the on arm (offOnly: only the off arm) got. */
  onOnly?: number;
  offOnly?: number;
  mcnemarP?: number;
  offMedian?: number;
  onMedian?: number;
}

export interface RouterRoundsSummary {
  rounds: Array<{ round: number; checks: RouterCheck[] }>;
  pooled: { rounds: number[]; checks: RouterCheck[] };
}

function hostOf(url: string, fallback: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return fallback;
  }
}

/** Last row wins for a repeated (arm, round, page), as in analyze.ts. */
function latest(rows: readonly ArmResult[], gold: Map<string, ExpGold>): Map<string, ArmResult> {
  const out = new Map<string, ArmResult>();
  for (const r of rows) if ((r.arm === OFF || r.arm === ON) && gold.has(r.pageId)) out.set(`${r.arm}|${r.round}|${r.pageId}`, r);
  return out;
}

interface Pair { cluster: string; a: number; b: number }

function check(scope: RouterCheck["scope"], metric: RouterMetric, pairs: Pair[], unpaired: number, o: BootOpts): RouterCheck {
  const bs = clusterBootstrapDiff(pairs, o);
  const n = pairs.length;
  const mean = (xs: number[]) => (xs.length === 0 ? Number.NaN : xs.reduce((s, x) => s + x, 0) / xs.length);
  const c: RouterCheck = {
    scope, metric, n, unpaired, clusters: bs.clusters,
    off: mean(pairs.map((p) => p.a)), on: mean(pairs.map((p) => p.b)),
    diff: bs.diff, lo: bs.lo, hi: bs.hi,
  };
  if (metric === "success" || metric === "confidentWrong" || metric === "browserShare") {
    c.onOnly = pairs.filter((p) => p.b === 1 && p.a === 0).length;
    c.offOnly = pairs.filter((p) => p.a === 1 && p.b === 0).length;
    c.mcnemarP = mcnemarExact(c.onOnly, c.offOnly);
  }
  if (metric === "latencyMs" || metric === "browserSeconds") {
    c.offMedian = n ? percentile(pairs.map((p) => p.a), 50) : Number.NaN;
    c.onMedian = n ? percentile(pairs.map((p) => p.b), 50) : Number.NaN;
  }
  return c;
}

interface BootOpts { resamples?: number; seed?: number }

function checksFor(gold: Map<string, ExpGold>, rows: Map<string, ArmResult>, rounds: number[], o: BootOpts): RouterCheck[] {
  type TaskUnit = { cluster: string; kind: TaskKind; off?: { s: number; cw: number }; on?: { s: number; cw: number } };
  const units = new Map<string, TaskUnit>();
  const pages = new Map<string, { cluster: string; off?: ArmResult; on?: ArmResult }>();
  for (const round of rounds) {
    for (const g of gold.values()) {
      const cluster = hostOf(g.url, g.pageId);
      for (const arm of [OFF, ON] as const) {
        const r = rows.get(`${arm}|${round}|${g.pageId}`);
        if (!r) continue;
        const side = arm === OFF ? "off" : "on";
        const p = pages.get(`${round}|${g.pageId}`) ?? { cluster };
        p[side] = r;
        pages.set(`${round}|${g.pageId}`, p);
        const score = scorePage(g, r);
        for (const kind of TASKS) {
          const t = score.tasks[kind];
          if (!t || t.noSignal) continue;
          const key = `${round}|${g.pageId}|${kind}`;
          const u = units.get(key) ?? { cluster, kind };
          u[side] = { s: t.correct ? 1 : 0, cw: t.confidentWrong ? 1 : 0 };
          units.set(key, u);
        }
      }
    }
  }
  const out: RouterCheck[] = [];
  for (const scope of ["overall", ...TASKS] as const) {
    for (const metric of ["success", "confidentWrong"] as const) {
      const pairs: Pair[] = [];
      let unpaired = 0;
      for (const u of units.values()) {
        if (scope !== "overall" && u.kind !== scope) continue;
        if (!u.off || !u.on) {
          unpaired++;
          continue;
        }
        const k = metric === "success" ? "s" : "cw";
        pairs.push({ cluster: u.cluster, a: u.off[k], b: u.on[k] });
      }
      out.push(check(scope, metric, pairs, unpaired, o));
    }
  }
  const pagePairs = (f: (r: ArmResult) => number) => {
    const pairs: Pair[] = [];
    let unpaired = 0;
    for (const p of pages.values()) {
      if (!p.off || !p.on) {
        unpaired++;
        continue;
      }
      pairs.push({ cluster: p.cluster, a: f(p.off), b: f(p.on) });
    }
    return { pairs, unpaired };
  };
  for (const [metric, f] of [
    ["latencyMs", (r: ArmResult) => r.latencyMs],
    ["browserShare", (r: ArmResult) => (r.browserSeconds > 0 ? 1 : 0)],
    ["browserSeconds", (r: ArmResult) => r.browserSeconds],
  ] as const) {
    const { pairs, unpaired } = pagePairs(f);
    out.push(check("page", metric, pairs, unpaired, o));
  }
  return out;
}

export function summariseRouterRounds(goldPages: readonly ExpGold[], rowsByRound: ReadonlyMap<number, readonly ArmResult[]>, o: BootOpts = {}): RouterRoundsSummary {
  const gold = new Map(goldPages.map((g) => [g.pageId, g]));
  const roundNums = [...rowsByRound.keys()].sort((a, b) => a - b);
  const all = latest([...rowsByRound.values()].flat(), gold);
  return {
    rounds: roundNums.map((round) => ({ round, checks: checksFor(gold, all, [round], o) })),
    pooled: { rounds: roundNums, checks: checksFor(gold, all, roundNums, o) },
  };
}

const RATE: ReadonlySet<RouterMetric> = new Set(["success", "confidentWrong", "browserShare"]);

function fmt(metric: RouterMetric, v: number | undefined, signed = false): string {
  if (v === undefined || Number.isNaN(v)) return "—";
  const s = signed && v > 0 ? "+" : "";
  if (RATE.has(metric)) return `${s}${(v * 100).toFixed(1)}${signed ? " pts" : "%"}`;
  if (metric === "latencyMs") return `${s}${Math.round(v)} ms`;
  return `${s}${v.toFixed(2)} s`;
}

function table(checks: readonly RouterCheck[]): string {
  const head =
    "| Scope | Metric | n | Hosts | Unpaired | Off | On | On - off | 95% CI (host bootstrap) | On-only / off-only | McNemar p | Median off / on |\n" +
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n";
  return head + checks.map((c) => [
    c.scope, c.metric, c.n, c.clusters, c.unpaired, fmt(c.metric, c.off), fmt(c.metric, c.on), fmt(c.metric, c.diff, true),
    `[${fmt(c.metric, c.lo, true)}, ${fmt(c.metric, c.hi, true)}]`,
    c.onOnly !== undefined ? `${c.onOnly}/${c.offOnly}` : "—",
    c.mcnemarP !== undefined ? c.mcnemarP.toFixed(4) : "—",
    c.offMedian !== undefined ? `${fmt(c.metric, c.offMedian)} / ${fmt(c.metric, c.onMedian)}` : "—",
  ].join(" | ")).map((l) => `| ${l} |`).join("\n") + "\n";
}

export function renderRouterRounds(s: RouterRoundsSummary, o: { rounds: number; routerEnv: Record<string, string>; shas?: Record<string, string> }): string {
  const env = Object.entries(o.routerEnv).map(([k, v]) => `${k}=${v}`).join(" ");
  let md = `## Router on vs off: ${s.rounds.length} of ${o.rounds} round(s)\n\n`;
  md += `Off = A-main (no HYPERCRAWL_ROUTER*), on = B-branch (${env}), same checkout${o.shas ? ` (${[...new Set(Object.values(o.shas))].join(", ")})` : ""}, own database per arm kept across rounds.\n`;
  md += "Task units: page x task (read, data) per round; page units: page per round (errored rows included). Differences are on - off.\n\n";
  for (const r of s.rounds) md += `### Round ${r.round}\n\n${table(r.checks)}\n`;
  md += `### Pooled (rounds ${s.pooled.rounds.join(", ")})\n\n${table(s.pooled.checks)}`;
  return md;
}

/* ------------------------------------------------------------------------------------------- */
/* CLI                                                                                         */
/* ------------------------------------------------------------------------------------------- */

function readRows(file: string): ArmResult[] {
  if (!existsSync(file)) return [];
  const out: ArmResult[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as ArmResult);
    } catch {
      /* torn line */
    }
  }
  return out;
}

function gitSha(root: string): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

async function main(): Promise<void> {
  if (process.env.HYPERCRAWL_EXP_HOLDOUT) throw new Error("router-rounds runs on dev data only; unset HYPERCRAWL_EXP_HOLDOUT");
  const args = parseRouterRoundsArgs(process.argv.slice(2));
  const pages = loadGold(args.gold);
  const { off, on } = routerArmEnvs(process.env, args.routerEnv);
  const sha = gitSha(args.root);
  if (!args.analyzeOnly) {
    const arms = [
      makeMcpArm({ name: OFF, root: args.root, dbUrl: args.dbOff, baseEnv: off, openSession: openMcpSession }),
      makeMcpArm({ name: ON, root: args.root, dbUrl: args.dbOn, baseEnv: on, openSession: openMcpSession }),
    ];
    for (let round = 1; round <= args.rounds; round++) {
      const t0 = Date.now();
      const res = await runRound(
        {
          pages, arms, round, out: args.out, concurrency: args.concurrency,
          ...(args.limit ? { limit: args.limit } : {}), ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}),
        },
        { now: () => Date.now(), describeEnv: async () => ({ chromium: chromiumVersion(), node: process.version, shas: { [OFF]: sha, [ON]: sha } }) },
      );
      console.error(`round ${round}: ${res.rowsWritten} rows in ${Math.round((Date.now() - t0) / 1000)} s${res.cutShort ? " (CUT SHORT)" : ""}`);
    }
  }
  const byRound = new Map<number, ArmResult[]>();
  for (let round = 1; round <= args.rounds; round++) {
    const rows = readRows(join(args.out, `round-${round}.jsonl`));
    if (rows.length) byRound.set(round, rows);
  }
  const summary = summariseRouterRounds(args.limit ? pages.slice(0, args.limit) : pages, byRound);
  const md = renderRouterRounds(summary, { rounds: args.rounds, routerEnv: args.routerEnv, shas: { [OFF]: sha, [ON]: sha } });
  writeFileSync(join(args.out, "router-rounds.md"), md);
  writeFileSync(join(args.out, "router-rounds.json"), JSON.stringify({ args: { ...args }, sha, summary }, null, 1));
  process.stdout.write(md);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
