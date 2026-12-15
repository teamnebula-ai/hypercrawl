/**
 * Phase 8 S3: where the head-to-head action tasks spend their time, and a paired speed
 * comparison between checkouts.
 *
 *   npx tsx bench/exp/h2h/profile.ts --arm base=<checkout>@<postgres-url> [--arm head=<checkout>@<postgres-url>]
 *     --out <dir> [--repeats 3] [--humanize auto[,off]] [--no-phases] [--tasks id,id]
 *
 * Runs the 15 loopback action tasks (tasks.ts) with the router driver exactly as run.ts does:
 * one fresh hypercrawl-mcp server per task, from each arm's own checkout, each arm on its own
 * database. Arms alternate order task by task (and the alternation flips every repeat), so
 * drift and warm-up fall on both. With phases on (default), the server runs with
 * DEBUG=pw:api and the session-open call is split by Playwright's own timestamps into: before
 * the launch, launch, context setup, new page, navigation, and the wait after navigation.
 * The same flag is set on every arm, so the comparison stays paired.
 *
 * Writes <out>/rows.jsonl (one row per arm, humanize setting, task and repeat; resumable) and
 * <out>/report.md. Results stay outside the repository.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { MemoryRouteLogStore } from "@hypercrawl/router";
import { bootstrapMedianCI, median, type MedianCI } from "../server-start.js";
import { mulberry32, percentile } from "../stats.js";
import { actionEnv } from "./fixtures.js";
import { gradeAction } from "./grade.js";
import { runRouterTask } from "./router-driver.js";
import { RecordingSession, openToolSession, type CallRecord } from "./session.js";
import { actionTasks } from "./tasks.js";

export interface DebugLine {
  /** Epoch ms from the line's ISO timestamp. */
  at: number;
  /** The rest of the line, namespace first ("pw:api => page.goto started"). */
  text: string;
}

/** A `debug`-module line as written to a non-TTY: "<ISO timestamp> <namespace> <message>". */
export function parseDebugLine(raw: string): DebugLine | null {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) (.*)$/.exec(raw.trim());
  if (!m) return null;
  const at = Date.parse(m[1]!);
  return Number.isFinite(at) ? { at, text: m[2]! } : null;
}

export interface OpenPhases {
  /** Call start to the browser launch (or, with a reused browser, to the new context). */
  preLaunchMs: number;
  /** browserType.launch; 0 when the pooled browser was reused. */
  launchMs: number;
  /** Identity probe, new context, init scripts and egress guard, up to the new page. */
  contextMs: number;
  /** browserContext.newPage up to page.goto. */
  pageMs: number;
  /** page.goto (domcontentloaded). */
  navigationMs: number;
  /** After the navigation until the call returned: the challenge/settle wait and the reply. */
  afterNavigationMs: number;
  browserReused: boolean;
}

/** Split a session-open call [start, end] by the server's pw:api lines. Null when it never navigated. */
export function openPhases(lines: readonly DebugLine[], start: number, end: number): OpenPhases | null {
  const inside = lines.filter((l) => l.at >= start && l.at <= end);
  const first = (re: RegExp) => inside.find((l) => re.test(l.text))?.at;
  const launchStart = first(/=> browserType\.launch started/);
  const launchEnd = first(/<= browserType\.launch succeeded/);
  const contextStart = first(/=> browser\.newContext started/);
  const pageStart = first(/=> browserContext\.newPage started/);
  const gotoStart = first(/=> page\.goto started/);
  const gotoEnd = first(/<= page\.goto succeeded/);
  if (pageStart === undefined || gotoStart === undefined || gotoEnd === undefined) return null;
  const reused = launchStart === undefined || launchEnd === undefined;
  const preEnd = reused ? (contextStart ?? pageStart) : launchStart;
  const setupStart = reused ? preEnd : launchEnd;
  return {
    preLaunchMs: preEnd - start,
    launchMs: reused ? 0 : launchEnd - launchStart,
    contextMs: pageStart - setupStart,
    pageMs: gotoStart - pageStart,
    navigationMs: gotoEnd - gotoStart,
    afterNavigationMs: end - gotoEnd,
    browserReused: reused,
  };
}

export interface ArmSpec {
  name: string;
  root: string;
  db: string;
}

export interface ProfileArgs {
  arms: ArmSpec[];
  out: string;
  repeats: number;
  humanize: string[];
  phases: boolean;
  tasks?: string[];
}

export function parseProfileArgs(argv: string[]): ProfileArgs {
  const { values } = parseArgs({
    args: argv,
    options: {
      arm: { type: "string", multiple: true }, out: { type: "string" }, repeats: { type: "string" },
      humanize: { type: "string" }, "no-phases": { type: "boolean" }, tasks: { type: "string" },
    },
  });
  const arms = (values.arm ?? []).map((spec) => {
    const m = /^([\w-]+)=([^@]+)@(.+)$/.exec(spec);
    if (!m) throw new Error(`--arm ${spec}: expected name=<checkout>@<postgres-url>`);
    return { name: m[1]!, root: m[2]!, db: m[3]! };
  });
  if (arms.length === 0) throw new Error("--arm name=<checkout>@<postgres-url> is required (once per arm)");
  if (!values.out) throw new Error("--out is required");
  const repeats = Number(values.repeats ?? 3);
  if (!Number.isInteger(repeats) || repeats < 1) throw new Error("--repeats must be a positive integer");
  const humanize = (values.humanize ?? "auto").split(",").map((s) => s.trim()).filter(Boolean);
  return {
    arms, out: values.out, repeats, humanize, phases: values["no-phases"] !== true,
    ...(values.tasks ? { tasks: values.tasks.split(",").map((s) => s.trim()) } : {}),
  };
}

export interface ProfileCall {
  step: string;
  ms: number;
  isError: boolean;
}

export interface ProfileRow {
  arm: string;
  humanize: string;
  taskId: string;
  repeat: number;
  /** Position of this arm within its task's pair (0 = ran first). */
  order: number;
  success: boolean;
  latencyMs: number;
  calls: ProfileCall[];
  open: OpenPhases | null;
  why?: string;
  error?: string;
}

function stepName(c: Pick<CallRecord, "tool" | "args">): string {
  if (c.tool === "hypercrawl_session") return String(c.args.action ?? "session");
  if (c.args.action === "script") return c.args.author === true ? "author" : c.args.confirm === true ? "commit" : "dry";
  return c.tool.replace("hypercrawl_", "");
}

export interface ArmComparison {
  humanize: string;
  base: string;
  branch: string;
  pairs: number;
  /** Tasks that succeeded on every repeat, per arm. */
  success: { base: number; branch: number; tasks: number };
  baseMedian: MedianCI;
  branchMedian: MedianCI;
  /** Paired differences branch - base (ms). */
  diff: MedianCI;
  /** 1 - median(branch) / median(base); bootstrap CI resampling (task, repeat) pairs. */
  speedup: { point: number; lo: number; hi: number };
  perTask: Array<{ taskId: string; base: number; branch: number }>;
}

export function summarizeArms(
  rows: readonly ProfileRow[],
  o: { base: string; branch: string; humanize: string; resamples?: number; seed?: number },
): ArmComparison {
  const mine = rows.filter((r) => r.humanize === o.humanize);
  const key = (r: ProfileRow) => `${r.taskId}#${r.repeat}`;
  const byBranch = new Map(mine.filter((r) => r.arm === o.branch).map((r) => [key(r), r]));
  const pairs = mine.filter((r) => r.arm === o.base && byBranch.has(key(r))).map((r) => ({ a: r, b: byBranch.get(key(r))! }));
  const a = pairs.map((p) => p.a.latencyMs);
  const b = pairs.map((p) => p.b.latencyMs);
  const resamples = o.resamples ?? 10_000;
  const rng = mulberry32((o.seed ?? 20261214) + 3);
  const ratios: number[] = [];
  const ba = new Array<number>(pairs.length);
  const bb = new Array<number>(pairs.length);
  for (let r = 0; r < resamples && pairs.length > 0; r++) {
    for (let i = 0; i < pairs.length; i++) {
      const j = Math.floor(rng() * pairs.length);
      ba[i] = a[j]!;
      bb[i] = b[j]!;
    }
    ratios.push(1 - median(bb) / median(ba));
  }
  const tasks = [...new Set(mine.map((r) => r.taskId))];
  const allOk = (arm: string) => tasks.filter((t) => {
    const rs = mine.filter((r) => r.arm === arm && r.taskId === t);
    return rs.length > 0 && rs.every((r) => r.success);
  }).length;
  const boot = { resamples, ...(o.seed !== undefined ? { seed: o.seed } : {}) };
  return {
    humanize: o.humanize, base: o.base, branch: o.branch, pairs: pairs.length,
    success: { base: allOk(o.base), branch: allOk(o.branch), tasks: tasks.length },
    baseMedian: bootstrapMedianCI(a, boot),
    branchMedian: bootstrapMedianCI(b, boot),
    diff: bootstrapMedianCI(pairs.map((p) => p.b.latencyMs - p.a.latencyMs), boot),
    speedup: { point: 1 - median(b) / median(a), lo: percentile(ratios, 2.5), hi: percentile(ratios, 97.5) },
    perTask: tasks.map((taskId) => ({
      taskId,
      base: median(pairs.filter((p) => p.a.taskId === taskId).map((p) => p.a.latencyMs)),
      branch: median(pairs.filter((p) => p.b.taskId === taskId).map((p) => p.b.latencyMs)),
    })),
  };
}

const PHASE_KEYS = ["preLaunchMs", "launchMs", "contextMs", "pageMs", "navigationMs", "afterNavigationMs"] as const;
const STEPS = ["open", "author", "dry", "commit", "close"] as const;

/** Per-arm medians of each open phase and each call, n = rows that have it. */
export function phaseTable(rows: readonly ProfileRow[]): string {
  const groups = [...new Set(rows.map((r) => `${r.arm}|${r.humanize}`))];
  const head = ["arm", "humanize", "n", "task total", ...STEPS.map((s) => `${s} call`), ...PHASE_KEYS.map((k) => `open: ${k.replace(/Ms$/, "")}`)];
  const out = [`| ${head.join(" | ")} |`, `|${head.map(() => " --- ").join("|")}|`];
  for (const g of groups) {
    const [arm, humanize] = g.split("|") as [string, string];
    const rs = rows.filter((r) => r.arm === arm && r.humanize === humanize);
    const med = (xs: number[]) => (xs.length ? `${Math.round(median(xs))}` : "-");
    const calls = STEPS.map((s) => med(rs.flatMap((r) => r.calls.filter((c) => c.step === s).map((c) => c.ms))));
    const opens = rs.map((r) => r.open).filter((o): o is OpenPhases => o !== null);
    const phases = PHASE_KEYS.map((k) => med(opens.map((o) => o[k])));
    out.push(`| ${arm} | ${humanize} | ${rs.length} | ${med(rs.map((r) => r.latencyMs))} | ${calls.join(" | ")} | ${phases.join(" | ")} |`);
  }
  return out.join("\n");
}

function readRows(file: string): ProfileRow[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).flatMap((l) => {
    try {
      return [JSON.parse(l) as ProfileRow];
    } catch {
      return [];
    }
  });
}

export function renderProfileReport(args: Pick<ProfileArgs, "arms" | "humanize">, rows: readonly ProfileRow[]): string {
  const lines = [
    "# S3 action-task profile",
    "",
    `Arms: ${args.arms.map((a) => a.name).join(", ")}. Rows: ${rows.length}. Medians in ms. Task total is runRouterTask wall time (server start excluded), as in run.ts.`,
    "",
    "## Per-phase medians",
    "",
    phaseTable(rows),
  ];
  if (args.arms.length >= 2) {
    const [base, branch] = [args.arms[0]!.name, args.arms[1]!.name];
    for (const h of args.humanize) {
      const s = summarizeArms(rows, { base, branch, humanize: h });
      if (s.pairs === 0) continue;
      const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
      lines.push(
        "",
        `## ${branch} vs ${base}, humanize ${h}`,
        "",
        `Pairs (task x repeat): ${s.pairs}. Success (every repeat): ${base} ${s.success.base}/${s.success.tasks}, ${branch} ${s.success.branch}/${s.success.tasks}.`,
        "",
        `Median per task: ${base} ${Math.round(s.baseMedian.median)} ms [${Math.round(s.baseMedian.lo)}, ${Math.round(s.baseMedian.hi)}], ` +
          `${branch} ${Math.round(s.branchMedian.median)} ms [${Math.round(s.branchMedian.lo)}, ${Math.round(s.branchMedian.hi)}].`,
        `Median paired difference: ${Math.round(s.diff.median)} ms [${Math.round(s.diff.lo)}, ${Math.round(s.diff.hi)}]. ` +
          `Speedup of the median: ${pct(s.speedup.point)} [${pct(s.speedup.lo)}, ${pct(s.speedup.hi)}] (95% bootstrap over pairs).`,
        "",
        `| task | ${base} median ms | ${branch} median ms |`,
        "| --- | --- | --- |",
        ...s.perTask.map((p) => `| ${p.taskId} | ${Math.round(p.base)} | ${Math.round(p.branch)} |`),
      );
    }
  }
  return lines.join("\n") + "\n";
}

async function main(): Promise<void> {
  const args = parseProfileArgs(process.argv.slice(2));
  mkdirSync(args.out, { recursive: true });
  const file = join(args.out, "rows.jsonl");
  const rowKey = (r: Pick<ProfileRow, "arm" | "humanize" | "taskId" | "repeat">) => `${r.arm}|${r.humanize}|${r.taskId}|${r.repeat}`;
  const done = new Set(readRows(file).map(rowKey));
  const runTag = `s3-${Date.now().toString(36)}`;
  const tasks = actionTasks().filter((t) => !args.tasks || args.tasks.includes(t.id));
  const store = new MemoryRouteLogStore();
  let unit = 0;

  for (let repeat = 0; repeat < args.repeats; repeat++) {
    for (const humanize of args.humanize) {
      for (const task of tasks) {
        const flip = unit++ % 2 === 1;
        const order = flip ? [...args.arms].reverse() : args.arms;
        for (const [pos, arm] of order.entries()) {
          if (done.has(rowKey({ arm: arm.name, humanize, taskId: task.id, repeat }))) continue;
          const env = await actionEnv(task, `${runTag}-${arm.name}-${humanize}-${repeat}`);
          const lines: DebugLine[] = [];
          let partial = "";
          const sink = (chunk: string) => {
            const parts = (partial + chunk).split("\n");
            partial = parts.pop() ?? "";
            for (const p of parts) {
              const l = parseDebugLine(p);
              if (l) lines.push(l);
            }
          };
          try {
            const inner = await openToolSession({
              root: resolve(arm.root), dbUrl: arm.db, fixture: true,
              extraEnv: {
                HYPERCRAWL_SCRIPT_MIN_GAP_S: "0", HYPERCRAWL_SCRIPT_DAILY_CAP: "1000", HYPERCRAWL_HUMANIZE: humanize,
                ...(args.phases ? { DEBUG: "pw:api", DEBUG_COLORS: "0" } : {}),
              },
              ...(args.phases ? { stderr: sink } : {}),
            });
            const session = new RecordingSession(inner, env.afterCall);
            const given = { ...env.given, idempotencyKey: `${runTag}-${arm.name}-${humanize}-${repeat}-${task.id}` };
            let o;
            try {
              o = await runRouterTask(task, { session, store, timeoutMs: 120_000, given, router: "v0" });
            } finally {
              await inner.close();
            }
            const g = gradeAction(task, env.truth(), o.claim);
            const openCall = session.calls.find((c) => c.tool === "hypercrawl_session" && c.args.action === "open");
            const row: ProfileRow = {
              arm: arm.name, humanize, taskId: task.id, repeat, order: pos, success: g.success, latencyMs: o.latencyMs,
              calls: session.calls.map((c) => ({ step: stepName(c), ms: c.ms, isError: c.isError })),
              open: args.phases && openCall?.at !== undefined ? openPhases(lines, openCall.at, openCall.at + openCall.ms) : null,
              why: g.why, ...(o.error ? { error: o.error.slice(0, 300) } : {}),
            };
            appendFileSync(file, JSON.stringify(row) + "\n");
            console.log(`${arm.name} ${humanize} r${repeat} ${task.id}: ${row.success ? "OK" : "FAIL"} ${row.latencyMs} ms ` +
              row.calls.map((c) => `${c.step}:${c.ms}`).join(" "));
          } catch (e) {
            console.error(`${arm.name} ${task.id}: harness error: ${e instanceof Error ? e.stack : String(e)}`);
          } finally {
            await env.close();
          }
        }
      }
    }
  }
  writeFileSync(join(args.out, "report.md"), renderProfileReport(args, readRows(file)));
  console.log(`wrote ${file} and ${join(args.out, "report.md")}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
