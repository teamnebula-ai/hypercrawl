/**
 * Inter-labeller agreement for the blind corpus.
 *
 * The first labeller's answers are the gold labels in bench/corpus/manifest.json.
 * A second labeller labels a stratified random sample with those answers hidden;
 * Cohen's kappa is computed on the overlap for the block label and the data-intent
 * label (does the needle sit in the page's machine-readable data?).
 *
 *   npx tsx bench/live/agreement.ts --export-sample /path/sample.json [--n 60] [--seed 42] [--labeller name]
 *       writes a second-label file with every answer set to null (fill it in, then save it as
 *       bench/corpus/labels-second.json or point BENCH_SECOND_LABELS at it)
 *   npx tsx bench/live/agreement.ts [--second /path/labels.json] [--json]
 *       prints kappa for the block and data-intent labels
 *
 * The live suite reports the same numbers (`agreement.*`) whenever the second label
 * file exists, and "not measured" otherwise.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { corpusDir, loadManifest, type CorpusEntry, type CorpusManifest } from "./corpus.js";

// ---------------------------------------------------------------------------
// Cohen's kappa

export interface KappaResult {
  n: number;
  /** null when undefined: no items, or chance agreement is 1 (both raters used one category only). */
  kappa: number | null;
  /** Observed agreement p_o. */
  observed: number;
  /** Agreement expected by chance p_e, from the two raters' marginals. */
  expected: number;
  categories: string[];
  /** matrix[i][j] = items rater A put in categories[i] and rater B in categories[j]. */
  matrix: number[][];
}

export function cohensKappa(pairs: ReadonlyArray<readonly [string | boolean, string | boolean]>): KappaResult {
  const cats = [...new Set(pairs.flatMap(([a, b]) => [String(a), String(b)]))].sort();
  const idx = new Map(cats.map((c, i) => [c, i]));
  const matrix = cats.map(() => cats.map(() => 0));
  for (const [a, b] of pairs) matrix[idx.get(String(a))!]![idx.get(String(b))!]!++;
  const n = pairs.length;
  if (n === 0) return { n, kappa: null, observed: 0, expected: 0, categories: cats, matrix };
  let agree = 0;
  let expected = 0;
  for (let i = 0; i < cats.length; i++) {
    agree += matrix[i]![i]!;
    const rowA = matrix[i]!.reduce((s, v) => s + v, 0);
    const colB = matrix.reduce((s, row) => s + row[i]!, 0);
    expected += (rowA / n) * (colB / n);
  }
  const observed = agree / n;
  const kappa = Math.abs(1 - expected) < 1e-12 ? null : (observed - expected) / (1 - expected);
  return { n, kappa, observed, expected, categories: cats, matrix };
}

/** Landis & Koch (1977) labels. */
export function interpretKappa(k: number): string {
  if (k < 0) return "poor";
  if (k <= 0.2) return "slight";
  if (k <= 0.4) return "fair";
  if (k <= 0.6) return "moderate";
  if (k <= 0.8) return "substantial";
  return "almost perfect";
}

// ---------------------------------------------------------------------------
// Second-label file

export interface SecondLabelItem {
  id: string;
  /** Helpers for the labeller (not answers). */
  url?: string;
  category?: string;
  /** The data-intent question's needle, when the page has one. */
  needle?: string | null;
  /** Where the snapshot lives, relative to the corpus directory. */
  snapshot?: string;
  /** Answers: null = not answered. */
  blocked: boolean | null;
  dataIntentExpectSuccess: boolean | null;
  note?: string;
}

export interface SecondLabelFile {
  schema: 1;
  kind: "second-labels";
  labeller: string;
  createdAt: string;
  seed?: number;
  instructions?: string;
  items: SecondLabelItem[];
}

export const LABEL_INSTRUCTIONS =
  "Open each snapshot (raw HTML in the corpus raw/ directory; never commit or publish it) and answer from the page alone. " +
  "blocked: true when the response is not the requested content because of bot protection, rate limiting or an auth wall " +
  "(an empty SPA shell or an unsupported-browser notice is not a block). " +
  "dataIntentExpectSuccess: only when a needle is listed and you judged the page not blocked; true when the needle text " +
  "appears in the page's machine-readable data (JSON-LD, inline JSON state such as __NEXT_DATA__, or microdata), false when it " +
  "is only in visible HTML. Leave null what you cannot judge. Do not look at bench/corpus/manifest.json or the overrides file.";

export function secondLabelsPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.BENCH_SECOND_LABELS ? path.resolve(env.BENCH_SECOND_LABELS) : path.join(corpusDir(env), "labels-second.json");
}

export function loadSecondLabels(env: NodeJS.ProcessEnv = process.env): SecondLabelFile | null {
  const p = secondLabelsPath(env);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, "utf8")) as SecondLabelFile;
}

const triState = (v: unknown): boolean => v === true || v === false || v === null;

export function validateSecondLabels(x: unknown): string[] {
  if (!x || typeof x !== "object") return ["second-label file is not an object"];
  const f = x as Partial<SecondLabelFile>;
  const errs: string[] = [];
  if (f.schema !== 1) errs.push("schema must be 1");
  if (f.kind !== "second-labels") errs.push('kind must be "second-labels"');
  if (typeof f.labeller !== "string" || !f.labeller.trim()) errs.push("labeller is required");
  if (!Array.isArray(f.items)) return [...errs, "items must be an array"];
  const seen = new Set<string>();
  for (const [i, it] of f.items.entries()) {
    const at = `items[${i}] (${(it as SecondLabelItem)?.id ?? "?"})`;
    if (!it || typeof it !== "object") { errs.push(`${at}: not an object`); continue; }
    if (typeof it.id !== "string" || !it.id) errs.push(`${at}: id is required`);
    if (seen.has(it.id)) errs.push(`${at}: duplicate id`);
    seen.add(it.id);
    if (!triState(it.blocked)) errs.push(`${at}: blocked must be true, false or null`);
    if (!triState(it.dataIntentExpectSuccess)) errs.push(`${at}: dataIntentExpectSuccess must be true, false or null`);
  }
  return errs;
}

// ---------------------------------------------------------------------------
// Stratified sample

/** Small deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(xs: T[], rand: () => number): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/**
 * Stratified random sample of labelled pages: strata are category x gold block label,
 * allocated proportionally (largest remainder) with at least one page per non-empty
 * stratum. Answers are hidden: every answer field is null.
 */
export function exportSample(
  manifest: CorpusManifest,
  opts: { n?: number; seed?: number; labeller?: string; now?: string } = {},
): SecondLabelFile {
  const seed = opts.seed ?? 42;
  const rand = rng(seed);
  const labelled = manifest.entries.filter((e) => e.gold);
  const n = Math.min(opts.n ?? 60, labelled.length);
  const strata = new Map<string, CorpusEntry[]>();
  for (const e of [...labelled].sort((a, b) => a.id.localeCompare(b.id))) {
    const k = `${e.category}|${e.gold!.blocked ? "blocked" : "ok"}`;
    strata.set(k, [...(strata.get(k) ?? []), e]);
  }
  const keys = [...strata.keys()].sort();
  const quota = new Map<string, number>();
  let assigned = 0;
  const rema: Array<[string, number]> = [];
  for (const k of keys) {
    const exact = (n * strata.get(k)!.length) / labelled.length;
    const q = Math.min(strata.get(k)!.length, Math.max(1, Math.floor(exact)));
    quota.set(k, q);
    assigned += q;
    rema.push([k, exact - Math.floor(exact)]);
  }
  rema.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (let i = 0; assigned < n && i < rema.length * 4; i++) {
    const k = rema[i % rema.length]![0];
    if (quota.get(k)! < strata.get(k)!.length) { quota.set(k, quota.get(k)! + 1); assigned++; }
  }
  while (assigned > n) {
    // more strata than n: drop from the largest quotas
    const k = [...quota.entries()].sort((a, b) => b[1] - a[1])[0]![0];
    quota.set(k, quota.get(k)! - 1);
    assigned--;
  }
  const picked: CorpusEntry[] = [];
  for (const k of keys) picked.push(...shuffle(strata.get(k)!, rand).slice(0, quota.get(k)!));
  const items: SecondLabelItem[] = shuffle(picked, rand).map((e) => ({
    id: e.id,
    url: e.url,
    category: e.category,
    needle: e.gold!.dataIntent?.needle ?? null,
    snapshot: `raw/${e.id}.json`,
    blocked: null,
    dataIntentExpectSuccess: null,
  }));
  return {
    schema: 1,
    kind: "second-labels",
    labeller: opts.labeller ?? "second-labeller",
    createdAt: opts.now ?? new Date().toISOString(),
    seed,
    instructions: LABEL_INSTRUCTIONS,
    items,
  };
}

// ---------------------------------------------------------------------------
// Agreement

export interface AgreementReport {
  labeller: string;
  /** Items in the second file whose id is in the labelled manifest. */
  overlap: number;
  /** Overlapping items with no block answer. */
  unanswered: number;
  unknownIds: string[];
  block: KappaResult;
  dataIntent: KappaResult;
  /** Ids where the two labellers disagree on the block label. */
  blockDisagreements: string[];
}

export function computeAgreement(manifest: CorpusManifest, second: SecondLabelFile): AgreementReport {
  const byId = new Map(manifest.entries.filter((e) => e.gold).map((e) => [e.id, e]));
  const unknownIds: string[] = [];
  const blockPairs: Array<[boolean, boolean]> = [];
  const diPairs: Array<[boolean, boolean]> = [];
  const blockDisagreements: string[] = [];
  let overlap = 0, unanswered = 0;
  for (const it of second.items) {
    const e = byId.get(it.id);
    if (!e) { unknownIds.push(it.id); continue; }
    overlap++;
    if (it.blocked === null) { unanswered++; continue; }
    blockPairs.push([e.gold!.blocked, it.blocked]);
    if (e.gold!.blocked !== it.blocked) blockDisagreements.push(it.id);
    if (e.gold!.dataIntent && it.dataIntentExpectSuccess !== null) diPairs.push([e.gold!.dataIntent.expectSuccess, it.dataIntentExpectSuccess]);
  }
  return { labeller: second.labeller, overlap, unanswered, unknownIds, block: cohensKappa(blockPairs), dataIntent: cohensKappa(diPairs), blockDisagreements };
}

/** Flat metrics for the live suite. An undefined kappa is omitted, never reported as 0. */
export function agreementMetrics(r: AgreementReport): Record<string, number> {
  const m: Record<string, number> = { "agreement.overlap": r.overlap, "agreement.unanswered": r.unanswered, "agreement.unknownIds": r.unknownIds.length };
  for (const [k, v] of [["block", r.block], ["dataIntent", r.dataIntent]] as const) {
    m[`agreement.${k}.n`] = v.n;
    if (v.n > 0) m[`agreement.${k}.observed`] = v.observed;
    if (v.kappa !== null) m[`agreement.${k}.kappa`] = v.kappa;
  }
  return m;
}

// ---------------------------------------------------------------------------

function main(): number {
  const argv = process.argv.slice(2);
  const arg = (name: string): string | undefined => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const manifest = loadManifest();
  if (!manifest) throw new Error("no corpus manifest");
  const out = arg("--export-sample");
  if (out) {
    const sample = exportSample(manifest, {
      n: Number(arg("--n") ?? 60),
      seed: Number(arg("--seed") ?? 42),
      ...(arg("--labeller") ? { labeller: arg("--labeller")! } : {}),
    });
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(path.resolve(out), JSON.stringify(sample, null, 2) + "\n");
    process.stderr.write(`agreement: wrote ${sample.items.length} items (answers hidden) to ${out}\n`);
    return 0;
  }
  const secondPath = arg("--second");
  const env = secondPath ? { ...process.env, BENCH_SECOND_LABELS: secondPath } : process.env;
  const second = loadSecondLabels(env);
  if (!second) {
    process.stdout.write(`agreement: not measured (no second label file at ${secondLabelsPath(env)})\n`);
    return 0;
  }
  const errs = validateSecondLabels(second);
  if (errs.length > 0) { for (const e of errs) process.stderr.write(`  - ${e}\n`); return 1; }
  const r = computeAgreement(manifest, second);
  if (argv.includes("--json")) { process.stdout.write(JSON.stringify(r, null, 2) + "\n"); return 0; }
  const line = (name: string, k: KappaResult): string =>
    `${name}: n=${k.n}, observed ${(k.observed * 100).toFixed(1)}%, chance ${(k.expected * 100).toFixed(1)}%, kappa ${k.kappa === null ? "undefined" : `${k.kappa.toFixed(3)} (${interpretKappa(k.kappa)})`}`;
  process.stdout.write(`labeller "${r.labeller}": ${r.overlap} overlapping items, ${r.unanswered} unanswered, ${r.unknownIds.length} unknown ids\n`);
  process.stdout.write(line("block", r.block) + "\n" + line("data intent", r.dataIntent) + "\n");
  if (r.blockDisagreements.length) process.stdout.write(`block disagreements: ${r.blockDisagreements.join(", ")}\n`);
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) process.exit(main());
