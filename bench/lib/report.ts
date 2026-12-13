/** Markdown rendering for run summaries, comparisons and gate output. */
import { directionOf, type GateFinding } from "../metrics.js";
import type { BenchResults, SuiteResult } from "./types.js";

function fmt(v: number | undefined): string {
  if (v === undefined) return "—";
  if (Number.isInteger(v)) return String(v);
  return String(Math.round(v * 10000) / 10000);
}

function failingCases(s: SuiteResult): string[] {
  const out: string[] = [];
  for (const c of s.cases) {
    if (s.name === "block-detection" && c.correct === false) out.push(`${c.id} (status ${c.status}, gold ${c.gold}, got ${c.predicted ?? "error"})`);
    if (s.name === "data-intent" && c.correct === false) out.push(`${c.id} (gold ${c.goldSuccess ? "success" : "fail"}, got ${c.success ? "success" : "fail"} via ${c.via ?? "error"}${c.success && !c.relevantOk ? ", irrelevant data" : ""})`);
    if (s.name === "extraction-heal") {
      const fields = (c.fields ?? {}) as Record<string, { outcome: string }>;
      for (const [f, r] of Object.entries(fields)) if (r.outcome !== "correct") out.push(`${c.id}.${f}: ${r.outcome}`);
    }
    if (s.name === "toolgen-validity") {
      const bad = (c.bad ?? []) as Array<{ field: string; selector: string; matches: number }>;
      for (const b of bad) out.push(`${c.id}.${b.field}: \`${b.selector}\` matches ${b.matches}`);
      if (c.error) out.push(`${c.id}: threw (${String(c.error).slice(0, 80)})`);
    }
  }
  return out;
}

export function renderSummary(r: BenchResults, opts: { details?: boolean } = {}): string {
  const lines: string[] = [];
  lines.push(`## HyperCrawl bench — \`${r.label}\``);
  lines.push("");
  lines.push(`Node ${r.env.node} · ${r.env.platform} · ${r.durationMs} ms · fixtures: ${Object.entries(r.fixtureCounts).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  lines.push("");
  lines.push("| Suite | Metric | Value |");
  lines.push("| --- | --- | --- |");
  for (const s of Object.values(r.suites)) {
    if (s.skipped) {
      lines.push(`| ${s.name} | (skipped) | ${s.skipReason ?? ""} |`);
      continue;
    }
    for (const [k, v] of Object.entries(s.metrics)) lines.push(`| ${s.name} | ${k} | ${fmt(v)} |`);
  }
  if (opts.details !== false) {
    for (const s of Object.values(r.suites)) {
      if (s.skipped || s.name === "perf" || s.name === "live" || s.name === "live-smoke") continue;
      const fails = failingCases(s);
      if (fails.length === 0) continue;
      lines.push("");
      lines.push(`<details><summary>${s.name}: ${fails.length} failing item(s)</summary>`);
      lines.push("");
      for (const f of fails) lines.push(`- ${f}`);
      lines.push("");
      lines.push("</details>");
    }
  }
  return lines.join("\n");
}

export function renderCompare(a: BenchResults, b: BenchResults): string {
  const lines: string[] = [];
  lines.push(`## Bench delta: \`${a.label}\` → \`${b.label}\``);
  lines.push("");
  lines.push("| Suite | Metric | " + a.label + " | " + b.label + " | Δ | |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  const suites = new Set([...Object.keys(a.suites), ...Object.keys(b.suites)]);
  for (const s of suites) {
    const am = a.suites[s]?.metrics ?? {};
    const bm = b.suites[s]?.metrics ?? {};
    const keys = new Set([...Object.keys(am), ...Object.keys(bm)]);
    for (const k of keys) {
      const av = am[k];
      const bv = bm[k];
      const d = av !== undefined && bv !== undefined ? bv - av : undefined;
      const dir = directionOf(k);
      let mark = "";
      if (d !== undefined && d !== 0 && dir) mark = (dir === "higher") === d > 0 ? "better" : "worse";
      lines.push(`| ${s} | ${k} | ${fmt(av)} | ${fmt(bv)} | ${d === undefined ? "—" : (d > 0 ? "+" : "") + fmt(d)} | ${mark} |`);
    }
  }
  return lines.join("\n");
}

export function renderGate(findings: GateFinding[]): string {
  const bad = findings.filter((f) => !f.ok);
  const lines = [`## Bench gate: ${bad.length === 0 ? "PASS" : `FAIL (${bad.length} regression(s))`}`, ""];
  lines.push("| Suite | Metric | Baseline | Current | Result |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const f of findings) lines.push(`| ${f.suite} | ${f.key} | ${fmt(f.baseline)} | ${fmt(f.current)} | ${f.ok ? "ok" : "**" + f.why + "**"} |`);
  return lines.join("\n");
}
