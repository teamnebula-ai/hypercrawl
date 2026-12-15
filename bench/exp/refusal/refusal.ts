/**
 * Phase 8 E2, the false-refusal eval.
 *
 *   npm run eval:refusal -- --dev <dev dir> [--gold <dev>/gold.json] [--subject live-p7snap] \
 *       [--arms B-branch,A-main] [--ab-reads name=<reads.jsonl> ...] [--exclude live-p7w1-harness-broken] [--out f.json]
 *
 * A false refusal is a dev page where the subject HyperCrawl arm returned a typed error or a blocked
 * result, but some arm or tool returned the gold needle: Readability, agent-browser or either
 * HyperCrawl arm, in any dev live run (and the agent-browser bench reads). Reports the count and the
 * rate (cluster-bootstrap CI over hosts), by page class and by error code, and the worst pages as
 * hosts only. `runRefusalEval` returns JSON for a gate; it applies no thresholds.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { loadLive } from "../analyze.js";
import { normalise, payloadHas } from "../score.js";
import type { ArmName, ArmResult, ExpGold } from "../types.js";
import { clusterBootstrapRatio, type Ratio } from "../page-state/score.js";
import { hostOf } from "../page-state/labels.js";

export interface EvidenceRow { source: string; pageId: string; returnedNeedle: boolean }

/** A row of an agent-browser bench reads.jsonl. */
export interface AbReadRow { pageId: string; system: string; form: string; needle?: boolean | null; error?: string }

/** The typed code of a refusal (`EMPTY`, `APP_SHELL`, ...), `BLOCKED` for a blocked result, null when served. */
export function refusalCode(r: Pick<ArmResult, "error" | "blocked">): string | null {
  if (r.error) return /^([A-Z][A-Z0-9_]+):/.exec(r.error)?.[1] ?? "UNTYPED";
  if (r.blocked === true) return "BLOCKED";
  return null;
}

export function liveNeedleReturned(r: ArmResult, needle: string): boolean {
  if (refusalCode(r) !== null) return false;
  if (r.data && payloadHas(r.data.payload, needle)) return true;
  return r.markdown !== null && normalise(r.markdown).includes(normalise(needle));
}

export function liveEvidence(rows: readonly ArmResult[], gold: ReadonlyMap<string, ExpGold>, source: string): EvidenceRow[] {
  const out: EvidenceRow[] = [];
  for (const r of rows) {
    const needle = gold.get(r.pageId)?.data?.needle;
    if (!needle) continue;
    out.push({ source: `${source}:${r.arm}`, pageId: r.pageId, returnedNeedle: liveNeedleReturned(r, needle) });
  }
  return out;
}

/** agent-browser reads only (the bench's own HyperCrawl rows are covered by the live runs). */
export function abEvidence(rows: readonly AbReadRow[], source: string): EvidenceRow[] {
  return rows
    .filter((r) => r.system === "agent-browser" && typeof r.needle === "boolean" && !r.error)
    .map((r) => ({ source: `${source}:${r.system}:${r.form}`, pageId: r.pageId, returnedNeedle: r.needle === true }));
}

export interface RefusalReport {
  eval: "refusal";
  subject: string;
  /** Subject pages (rows) considered. */
  pages: number;
  /** Pages with a gold needle. */
  withNeedle: number;
  /** Pages where some arm or tool returned the needle (the denominator of `rate`). */
  eligible: number;
  /** Subject refusals over all pages. */
  refused: number;
  falseRefusals: number;
  /** falseRefusals / eligible, cluster bootstrap over hosts. */
  rate: Ratio;
  /** falseRefusals / pages. */
  rateOfPages: Ratio;
  byStratum: Record<string, { eligible: number; falseRefusals: number; rate: Ratio }>;
  byCode: Record<string, number>;
  /** False refusals, hosts only, most evidence sources first. */
  worst: Array<{ host: string; stratum: string; code: string; evidenceSources: number }>;
}

export function computeFalseRefusals(
  input: { gold: readonly ExpGold[]; subject: { name: string; rows: readonly ArmResult[] }; evidence: readonly EvidenceRow[] },
  opts: { resamples?: number; seed?: number } = {},
): RefusalReport {
  const gold = new Map(input.gold.map((g) => [g.pageId, g]));
  const sources = new Map<string, Set<string>>();
  for (const e of input.evidence) {
    if (!e.returnedNeedle) continue;
    const s = sources.get(e.pageId) ?? new Set<string>();
    s.add(e.source);
    sources.set(e.pageId, s);
  }
  const units: Array<{ host: string; stratum: string; eligible: boolean; fr: boolean; code: string | null; n: number }> = [];
  let withNeedle = 0;
  let refused = 0;
  for (const r of input.subject.rows) {
    const g = gold.get(r.pageId);
    if (!g) continue;
    const code = refusalCode(r);
    if (code) refused++;
    const hasNeedle = Boolean(g.data?.needle);
    if (hasNeedle) withNeedle++;
    const n = hasNeedle ? (sources.get(r.pageId)?.size ?? 0) : 0;
    units.push({ host: hostOf(g.url), stratum: g.stratum, eligible: n > 0, fr: n > 0 && code !== null, code, n });
  }
  const o = { resamples: opts.resamples ?? 2000, seed: opts.seed ?? 20261214 };
  const eligible = units.filter((u) => u.eligible);
  const byStratum: RefusalReport["byStratum"] = {};
  for (const s of [...new Set(units.map((u) => u.stratum))].sort()) {
    const e = eligible.filter((u) => u.stratum === s);
    byStratum[s] = {
      eligible: e.length,
      falseRefusals: e.filter((u) => u.fr).length,
      rate: clusterBootstrapRatio(e.map((u) => ({ cluster: u.host, num: u.fr ? 1 : 0, den: 1 })), o),
    };
  }
  const byCode: Record<string, number> = {};
  for (const u of units) if (u.fr) byCode[u.code!] = (byCode[u.code!] ?? 0) + 1;
  return {
    eval: "refusal",
    subject: input.subject.name,
    pages: units.length,
    withNeedle,
    eligible: eligible.length,
    refused,
    falseRefusals: eligible.filter((u) => u.fr).length,
    rate: clusterBootstrapRatio(eligible.map((u) => ({ cluster: u.host, num: u.fr ? 1 : 0, den: 1 })), o),
    rateOfPages: clusterBootstrapRatio(units.map((u) => ({ cluster: u.host, num: u.fr ? 1 : 0, den: 1 })), o),
    byStratum,
    byCode,
    worst: units.filter((u) => u.fr).sort((a, b) => b.n - a.n || a.host.localeCompare(b.host))
      .map((u) => ({ host: u.host, stratum: u.stratum, code: u.code!, evidenceSources: u.n })),
  };
}

export interface RefusalEvalOptions {
  goldPath: string;
  /** Directory holding the dev live runs (live-*). */
  devDir: string;
  /** The run whose HyperCrawl arms are judged. */
  subjectRun: string;
  subjectArms: ArmName[];
  /** agent-browser reads files, as `name=path` or a bare path (named after its directory). */
  abReads: string[];
  /** Live runs not used as evidence (e.g. a run with a known harness bug). */
  excludeRuns?: string[];
  resamples?: number;
  seed?: number;
}

export interface RefusalEvalResult {
  eval: "refusal";
  subjectRun: string;
  evidenceSources: string[];
  excludedRuns: string[];
  subjects: Record<string, RefusalReport>;
}

export function runRefusalEval(o: RefusalEvalOptions): RefusalEvalResult {
  const all = [o.goldPath, o.devDir, ...o.abReads];
  if (all.some((p) => /holdout/i.test(p))) throw new Error("refusal eval is dev-only: holdout is sealed");
  const parsed = JSON.parse(fs.readFileSync(o.goldPath, "utf8")) as ExpGold[] | { pages: ExpGold[] };
  const gold = Array.isArray(parsed) ? parsed : parsed.pages;
  const goldMap = new Map(gold.map((g) => [g.pageId, g]));
  const excluded = new Set(o.excludeRuns ?? []);
  const evidence: EvidenceRow[] = [];
  let subjectRows: ArmResult[] | null = null;
  const runs = fs.readdirSync(o.devDir).filter((n) => n.startsWith("live") && fs.statSync(path.join(o.devDir, n)).isDirectory()).sort();
  for (const run of runs) {
    if (excluded.has(run)) continue;
    const { results } = loadLive(path.join(o.devDir, run));
    if (run === o.subjectRun) subjectRows = results;
    evidence.push(...liveEvidence(results, goldMap, run));
  }
  if (!subjectRows) throw new Error(`subject run ${o.subjectRun} not found under ${o.devDir}`);
  for (const spec of o.abReads) {
    const eq = spec.indexOf("=");
    const file = eq > 0 ? spec.slice(eq + 1) : spec;
    const name = eq > 0 ? spec.slice(0, eq) : path.basename(path.dirname(file));
    const rows = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as AbReadRow);
    evidence.push(...abEvidence(rows, name));
  }
  const subjects: Record<string, RefusalReport> = {};
  for (const arm of o.subjectArms) {
    subjects[arm] = computeFalseRefusals(
      { gold, subject: { name: `${o.subjectRun}:${arm}`, rows: subjectRows.filter((r) => r.arm === arm) }, evidence },
      { resamples: o.resamples, seed: o.seed },
    );
  }
  return {
    eval: "refusal",
    subjectRun: o.subjectRun,
    evidenceSources: [...new Set(evidence.filter((e) => e.returnedNeedle).map((e) => e.source))].sort(),
    excludedRuns: [...excluded].sort(),
    subjects,
  };
}

function args(argv: string[], name: string): string[] {
  const out: string[] = [];
  argv.forEach((a, i) => { if (a === `--${name}` && argv[i + 1] !== undefined) out.push(argv[i + 1]!); });
  return out;
}

function main(): void {
  const argv = process.argv.slice(2);
  const dev = args(argv, "dev")[0];
  if (!dev) {
    console.error("usage: npm run eval:refusal -- --dev <dev dir> [--gold f] [--subject live-p7snap] [--arms B-branch,A-main] [--ab-reads name=f ...] [--exclude run ...] [--out f.json]");
    process.exit(2);
  }
  const res = runRefusalEval({
    goldPath: path.resolve(args(argv, "gold")[0] ?? path.join(dev, "gold.json")),
    devDir: path.resolve(dev),
    subjectRun: args(argv, "subject")[0] ?? "live-p7snap",
    subjectArms: (args(argv, "arms")[0] ?? "B-branch,A-main").split(",") as ArmName[],
    abReads: args(argv, "ab-reads"),
    // live-p7w1-harness-broken: a Phase 7 run whose harness was broken; not evidence unless asked for.
    excludeRuns: args(argv, "exclude").length ? args(argv, "exclude") : ["live-p7w1-harness-broken"],
    ...(args(argv, "resamples")[0] ? { resamples: Number(args(argv, "resamples")[0]) } : {}),
  });
  const text = JSON.stringify(res, null, 2);
  const out = args(argv, "out")[0];
  if (out) fs.writeFileSync(path.resolve(out), text + "\n");
  console.log(text);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
