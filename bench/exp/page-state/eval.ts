/**
 * Phase 8 E1, the page-state eval.
 *
 *   npm run eval:page-state -- --corpus <dev corpus dir> [--labels bench/page-state-labels.json] [--out f.json]
 *       [--split 0.7 [--split-seed n]]   also score a tune split (that fraction of hosts) and the held-back rest
 *
 * Joins the committed labels (bench/page-state-labels.json) with the dev captures, runs each read
 * path's classifier and prints JSON: per-class precision/recall with cluster-bootstrap CIs, the
 * blocked+app_shell group (the F1 bar) and a confusion matrix per path. `runPageStateEval` is the
 * function a gate calls; it applies no thresholds itself.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { RawSnapshot } from "../../live/corpus.js";
import { BASELINE_PATHS, type EvalPath } from "./baseline.js";
import { capturesFor, type Capture, type PageState, type PageStateLabelFile } from "./labels.js";
import { scorePageState, type LabelledCapture, type PageStateScore } from "./score.js";

export interface PageStateEvalOptions {
  labelsPath: string;
  /** Directory holding raw/<pageId>.json captures. */
  corpusDir: string;
  paths?: Record<string, EvalPath>;
  resamples?: number;
  seed?: number;
  /**
   * Host split for tuning: `fraction` of hosts (by a seeded hash) form the tune set, the rest
   * are held back. Each path is then also scored on both halves (result `splits`).
   */
  split?: { fraction: number; seed?: number };
}

/** Default seed of the host split, so tune/held stay the same across runs. */
export const SPLIT_SEED = 8;

/** FNV-1a of seed and host, in [0, 1): a stable per-host draw. */
function hostDraw(host: string, seed: number): number {
  let h = 0x811c9dc5 ^ seed;
  for (const ch of host) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h >>> 0) / 0x100000000;
}

/** True when `host` is in the tune part of a `fraction` split. */
export function inTuneSplit(host: string, fraction: number, seed = SPLIT_SEED): boolean {
  return hostDraw(host, seed) < fraction;
}

export interface PageStateEvalResult {
  eval: "page-state";
  labels: { captures: number; unresolved: number; missingRaw: number; counts: Partial<Record<PageState, number>>; kappa: number | null; spendUsd: number };
  paths: Record<string, { captures: EvalPath["captures"]; score: PageStateScore }>;
  splits?: {
    fraction: number;
    seed: number;
    tune: { hosts: number; captures: number; paths: Record<string, { captures: EvalPath["captures"]; score: PageStateScore }> };
    held: { hosts: number; captures: number; paths: Record<string, { captures: EvalPath["captures"]; score: PageStateScore }> };
  };
}

export function runPageStateEval(o: PageStateEvalOptions): PageStateEvalResult {
  if (/holdout/i.test(o.corpusDir) || /holdout/i.test(o.labelsPath)) throw new Error("page-state eval is dev-only: holdout is sealed");
  const file = JSON.parse(fs.readFileSync(o.labelsPath, "utf8")) as PageStateLabelFile;
  const rawCache = new Map<string, Capture[] | null>();
  const capturesOf = (pageId: string): Capture[] | null => {
    if (!rawCache.has(pageId)) {
      const p = path.join(o.corpusDir, "raw", `${pageId}.json`);
      rawCache.set(pageId, fs.existsSync(p) ? capturesFor(JSON.parse(fs.readFileSync(p, "utf8")) as RawSnapshot) : null);
    }
    return rawCache.get(pageId)!;
  };

  const all: Array<LabelledCapture & { pageId: string }> = [];
  let unresolved = 0;
  let missingRaw = 0;
  const counts: Partial<Record<PageState, number>> = {};
  for (const l of file.labels) {
    if (!l.label) { unresolved++; continue; }
    const capture = capturesOf(l.pageId)?.find((c) => c.view === l.view);
    if (!capture) { missingRaw++; continue; }
    counts[l.label] = (counts[l.label] ?? 0) + 1;
    all.push({ pageId: l.pageId, capture, label: l.label, cluster: l.host });
  }
  const renderedPages = new Set(all.filter((x) => x.capture.view === "rendered").map((x) => x.pageId));
  const pick = (set: EvalPath["captures"]) =>
    set === "all" ? all
      : set === "plain" ? all.filter((x) => x.capture.view === "plain")
        : all.filter((x) => (renderedPages.has(x.pageId) ? x.capture.view === "rendered" : x.capture.view === "plain"));

  const scoreAll = (keep: (x: (typeof all)[number]) => boolean): PageStateEvalResult["paths"] => {
    const paths: PageStateEvalResult["paths"] = {};
    for (const [name, p] of Object.entries(o.paths ?? BASELINE_PATHS)) {
      paths[name] = { captures: p.captures, score: scorePageState(pick(p.captures).filter(keep), p.classify, { resamples: o.resamples, seed: o.seed }) };
    }
    return paths;
  };
  const out: PageStateEvalResult = {
    eval: "page-state",
    labels: { captures: all.length, unresolved, missingRaw, counts, kappa: file.meta.kappa, spendUsd: file.meta.spendUsd },
    paths: scoreAll(() => true),
  };
  if (o.split) {
    const seed = o.split.seed ?? SPLIT_SEED;
    const tune = (x: (typeof all)[number]) => inTuneSplit(x.cluster, o.split!.fraction, seed);
    const part = (keep: (x: (typeof all)[number]) => boolean) => {
      const rows = all.filter(keep);
      return { hosts: new Set(rows.map((x) => x.cluster)).size, captures: rows.length, paths: scoreAll(keep) };
    };
    out.splits = { fraction: o.split.fraction, seed, tune: part(tune), held: part((x) => !tune(x)) };
  }
  return out;
}

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

function main(): void {
  const argv = process.argv.slice(2);
  const corpus = arg(argv, "corpus") ?? process.env.BENCH_CORPUS_DIR;
  if (!corpus) {
    console.error("usage: npm run eval:page-state -- --corpus <dev corpus dir> [--labels bench/page-state-labels.json] [--out f.json] [--resamples 2000] [--split 0.7 [--split-seed n]]");
    process.exit(2);
  }
  const res = runPageStateEval({
    labelsPath: path.resolve(arg(argv, "labels") ?? path.join(path.dirname(new URL(import.meta.url).pathname), "..", "..", "page-state-labels.json")),
    corpusDir: path.resolve(corpus),
    ...(arg(argv, "resamples") ? { resamples: Number(arg(argv, "resamples")) } : {}),
    ...(arg(argv, "split") ? { split: { fraction: Number(arg(argv, "split")), ...(arg(argv, "split-seed") ? { seed: Number(arg(argv, "split-seed")) } : {}) } } : {}),
  });
  const text = JSON.stringify(res, null, 2);
  const out = arg(argv, "out");
  if (out) fs.writeFileSync(path.resolve(out), text + "\n");
  console.log(text);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
