/**
 * Per-driver summary with n and bootstrap 95% CIs (tasks resampled with
 * replacement; mulberry32 seeded, so a report is reproducible). Tasks that never
 * ran (a BLOCKED driver, a budget stop) are counted apart, not as failures.
 */
import type { BlockScoring } from "../score.js";
import { mulberry32, percentile } from "../stats.js";
import type { DriverName, Tokens } from "./outcome.js";
import type { TaskKind } from "./tasks.js";

export interface TaskRow {
  driver: DriverName;
  taskId: string;
  kind: TaskKind;
  success: boolean;
  confidentWrong: boolean;
  latencyMs: number;
  toolCalls: number;
  tokens: Tokens;
  usd: number;
  /** false: the task was not run (driver BLOCKED, budget exhausted before it). */
  ran: boolean;
  why?: string;
  error?: string;
  plan?: { source: "template" | "bench"; templateId?: string; decisions: string[]; gap?: string };
  /** Read tasks run with --block-scoring browser-readable: the grade under that secondary block rule. */
  secondary?: { blockScoring: BlockScoring; success: boolean; confidentWrong: boolean; why: string };
}

export interface Estimate {
  value: number | null;
  lo: number | null;
  hi: number | null;
}

export function bootstrapCI<T>(xs: readonly T[], stat: (sample: T[]) => number | null, opts: { resamples?: number; seed?: number } = {}): Estimate {
  const value = xs.length ? stat([...xs]) : null;
  if (value === null || xs.length === 0) return { value, lo: null, hi: null };
  const rng = mulberry32(opts.seed ?? 20261213);
  const draws: number[] = [];
  for (let r = 0; r < (opts.resamples ?? 10_000); r++) {
    const s: T[] = [];
    for (let i = 0; i < xs.length; i++) s.push(xs[Math.floor(rng() * xs.length)]!);
    const v = stat(s);
    if (v !== null && Number.isFinite(v)) draws.push(v);
  }
  return { value, lo: draws.length ? percentile(draws, 2.5) : null, hi: draws.length ? percentile(draws, 97.5) : null };
}

export interface Summary {
  n: number;
  notRun: number;
  successes: number;
  success: Estimate;
  confidentWrong: Estimate;
  latencyP50: Estimate;
  latencyP95: Estimate;
  toolCalls: Estimate;
  tokens: Estimate;
  usdTotal: number;
  usdPerSuccess: Estimate;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);

export function summarize(all: TaskRow[], opts: { resamples?: number } = {}): Summary {
  const rows = all.filter((r) => r.ran);
  const o = { resamples: opts.resamples ?? 10_000 };
  const usdPerSuccess = (s: TaskRow[]) => {
    const k = s.filter((r) => r.success).length;
    return k === 0 ? null : s.reduce((a, r) => a + r.usd, 0) / k;
  };
  return {
    n: rows.length,
    notRun: all.length - rows.length,
    successes: rows.filter((r) => r.success).length,
    success: bootstrapCI(rows, (s) => mean(s.map((r) => (r.success ? 1 : 0))), o),
    confidentWrong: bootstrapCI(rows, (s) => mean(s.map((r) => (r.confidentWrong ? 1 : 0))), o),
    latencyP50: bootstrapCI(rows, (s) => percentile(s.map((r) => r.latencyMs), 50), o),
    latencyP95: bootstrapCI(rows, (s) => percentile(s.map((r) => r.latencyMs), 95), o),
    toolCalls: bootstrapCI(rows, (s) => mean(s.map((r) => r.toolCalls)), o),
    tokens: bootstrapCI(rows, (s) => mean(s.map((r) => r.tokens.total)), o),
    usdTotal: rows.reduce((a, r) => a + r.usd, 0),
    usdPerSuccess: bootstrapCI(rows, usdPerSuccess, o),
  };
}

const f = (v: number | null, digits: number) => (v === null ? "n/a" : v.toFixed(digits));
const ci = (e: Estimate, digits: number, scale = 1) =>
  e.value === null ? "n/a" : `${f(e.value * scale, digits)} [${f(e.lo === null ? null : e.lo * scale, digits)}, ${f(e.hi === null ? null : e.hi * scale, digits)}]`;

export function renderTable(rows: TaskRow[]): string {
  const lines = [
    "| driver | tasks | n | not run | success % [95% CI] | confident-wrong % [95% CI] | p50 latency s [CI] | p95 latency s [CI] | tool calls/task [CI] | tokens/task [CI] | $ total | $ per success [CI] |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  const drivers = [...new Set(rows.map((r) => r.driver))];
  for (const d of drivers) {
    for (const kind of ["all", "read", "action", "workflow"] as const) {
      const sel = rows.filter((r) => r.driver === d && (kind === "all" || r.kind === kind));
      if (sel.length === 0) continue;
      const s = summarize(sel);
      lines.push(
        `| ${d} | ${kind} | ${s.n} | ${s.notRun} | ${ci(s.success, 1, 100)} | ${ci(s.confidentWrong, 1, 100)} | ${ci(s.latencyP50, 1, 1 / 1000)} | ${ci(s.latencyP95, 1, 1 / 1000)} | ` +
          `${ci(s.toolCalls, 1)} | ${ci(s.tokens, 0)} | ${s.usdTotal.toFixed(4)} | ${ci(s.usdPerSuccess, 4)} |`,
      );
    }
  }
  return lines.join("\n");
}

export function renderReport(o: { rows: TaskRow[]; notes: string[]; title?: string }): string {
  const parts = [`# ${o.title ?? "Phase 7 P7.6 head-to-head"}`, ""];
  const secondaryRule = o.rows.find((r) => r.secondary)?.secondary?.blockScoring;
  if (secondaryRule) {
    parts.push(`**Primary scoring** (block task: strict, the default). A secondary scoring under the ${secondaryRule} block rule follows the notes.`, "");
  }
  parts.push(renderTable(o.rows), "");
  if (o.notes.length) parts.push("## Notes", "", ...o.notes.map((n) => `- ${n}`), "");
  if (secondaryRule) {
    // Rows without a secondary grade (actions, workflows, rows recorded without the flag) keep their primary grade.
    const sec = o.rows.map((r) => (r.secondary ? { ...r, success: r.ran && r.secondary.success, confidentWrong: r.ran && r.secondary.confidentWrong } : r));
    const missing = o.rows.filter((r) => r.kind === "read" && r.ran && !r.secondary).length;
    parts.push(
      `## Secondary scoring: ${secondaryRule} block rule`,
      "",
      "Read tasks only change: when gold says blocked and the driver says open, real returned content counts as right; challenge or denied text stays wrong and confidently wrong (bench/exp/score.ts). No product gain is claimed from this scoring." +
        (missing ? ` ${missing} ran read rows were recorded without a secondary grade and keep their primary grade here.` : ""),
      "",
      renderTable(sec),
      "",
    );
  }
  parts.push("## Per task", "", "| driver | task | ran | success | confident-wrong | latency s | tool calls | plan | why / error |", "|---|---|---|---|---|---|---|---|---|");
  for (const r of o.rows) {
    const plan = r.plan ? `${r.plan.source}${r.plan.templateId ? `:${r.plan.templateId}` : ""}${r.plan.gap ? ` GAP: ${r.plan.gap}` : ""}` : "";
    const why = [r.why, r.error].filter(Boolean).join("; ").replace(/\|/g, "/").replace(/\s+/g, " ").slice(0, 300);
    parts.push(`| ${r.driver} | ${r.taskId} | ${r.ran ? "yes" : "no"} | ${r.success ? "yes" : "no"} | ${r.confidentWrong ? "yes" : "no"} | ${(r.latencyMs / 1000).toFixed(1)} | ${r.toolCalls} | ${plan.replace(/\|/g, "/").slice(0, 200)} | ${why} |`);
  }
  return parts.join("\n") + "\n";
}
