/**
 * HyperCrawl benchmark runner.
 *
 *   npm run bench                              run all offline suites (+ live if BENCH_LIVE=1)
 *   npm run bench -- --label after             write bench/results/after.json
 *   npm run bench -- --compare a.json b.json   print a delta table, run nothing
 *   npm run bench -- --gate                    run, then fail on regression vs bench/baseline.json
 *   npm run bench -- --suite block-detection   run one suite (repeatable)
 *   npm run bench -- --write-baseline          also overwrite bench/baseline.json
 *
 * Offline and deterministic: no network, browser, Docker or database.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { runBlockDetection } from "./suites/block-detection.js";
import { runDataIntentSuite } from "./suites/data-intent.js";
import { runExtractionHeal } from "./suites/extraction-heal.js";
import { runToolgenValidity } from "./suites/toolgen-validity.js";
import { runPerf } from "./suites/perf.js";
import { runLiveSmoke } from "./live/smoke.js";
import { runLiveCorpus } from "./live/suite.js";
import { runScale } from "./suites/scale.js";
import { runToolSurface } from "./suites/tool-surface.js";
import { runLearningSuite, loadLearningFixtures } from "./suites/learning.js";
import { runDocuments } from "./suites/documents.js";
import { runLearnSettleSuite, loadLearnSettleFixtures } from "./suites/learn-settle.js";
import {
  loadBlockFixtures,
  loadDataIntentFixtures,
  loadExtractionFixtures,
  loadToolgenFixtures,
} from "./lib/fixtures.js";
import { renderCompare, renderGate, renderSummary } from "./lib/report.js";
import type { BenchResults, SuiteResult } from "./lib/types.js";
import { BENCH_DIR, errMsg, readJson } from "./lib/util.js";
import { evaluateGate } from "./metrics.js";

interface Args {
  label: string;
  compare?: [string, string];
  gate: boolean;
  writeBaseline: boolean;
  suites: string[];
}

function parseArgs(argv: string[]): Args {
  const args: Args = { label: "latest", gate: false, writeBaseline: false, suites: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--label") args.label = argv[++i] ?? args.label;
    else if (a === "--gate") args.gate = true;
    else if (a === "--write-baseline") args.writeBaseline = true;
    else if (a === "--suite") args.suites.push(argv[++i] ?? "");
    else if (a === "--compare") {
      const x = argv[++i];
      const y = argv[++i];
      if (!x || !y) throw new Error("--compare needs two result files");
      args.compare = [x, y];
    } else if (a === "--help" || a === "-h") {
      process.stdout.write(
        "usage: npm run bench -- [--label name] [--gate] [--suite name]... [--write-baseline] | --compare a.json b.json\n",
      );
      process.exit(0);
    } else throw new Error(`unknown argument: ${a}`);
  }
  if (!/^[\w.-]+$/.test(args.label)) throw new Error(`invalid label: ${args.label}`);
  return args;
}

const SUITES: Record<string, () => SuiteResult | Promise<SuiteResult>> = {
  "block-detection": runBlockDetection,
  "data-intent": runDataIntentSuite,
  "extraction-heal": runExtractionHeal,
  "toolgen-validity": runToolgenValidity,
  learning: runLearningSuite,
  "learn-settle": runLearnSettleSuite,
  perf: runPerf,
  scale: runScale,
  "tool-surface": runToolSurface,
  documents: runDocuments,
  live: () => runLiveCorpus(),
  "live-smoke": runLiveSmoke,
};

async function runAll(args: Args): Promise<BenchResults> {
  const t0 = performance.now();
  const selected = args.suites.length > 0 ? args.suites : Object.keys(SUITES);
  const suites: Record<string, SuiteResult> = {};
  for (const name of selected) {
    const fn = SUITES[name];
    if (!fn) throw new Error(`unknown suite: ${name} (known: ${Object.keys(SUITES).join(", ")})`);
    process.stderr.write(`bench: running ${name}...\n`);
    try {
      suites[name] = await fn();
    } catch (e) {
      // A crashed suite reports no metrics; the gate treats missing metrics as a failure.
      process.stderr.write(`bench: suite ${name} crashed: ${errMsg(e)}\n`);
      suites[name] = { name, metrics: {}, cases: [{ id: "suite", error: errMsg(e) }], durationMs: 0 };
    }
  }
  return {
    schema: 1,
    label: args.label,
    generatedAt: new Date().toISOString(),
    env: { node: process.version, platform: `${process.platform}-${process.arch}` },
    durationMs: Math.round(performance.now() - t0),
    fixtureCounts: {
      "block-detection": loadBlockFixtures().length,
      "data-intent": loadDataIntentFixtures().length,
      "extraction-heal": loadExtractionFixtures().length,
      "toolgen-validity": loadToolgenFixtures().length,
      learning: loadLearningFixtures().length,
      "learn-settle": loadLearnSettleFixtures().length,
    },
    suites,
  };
}

function writeJson(p: string, v: unknown): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(v, null, 2) + "\n");
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));

  if (args.compare) {
    const [a, b] = args.compare.map((p) => readJson<BenchResults>(path.resolve(p))) as [BenchResults, BenchResults];
    process.stdout.write(renderCompare(a, b) + "\n");
    return 0;
  }

  const results = await runAll(args);
  const out = path.join(BENCH_DIR, "results", `${results.label}.json`);
  writeJson(out, results);
  if (args.writeBaseline) writeJson(path.join(BENCH_DIR, "baseline.json"), results);
  process.stdout.write(renderSummary(results) + "\n");
  process.stderr.write(`bench: wrote ${path.relative(process.cwd(), out)}\n`);

  if (args.gate) {
    const baselinePath = path.join(BENCH_DIR, "baseline.json");
    if (!fs.existsSync(baselinePath)) {
      process.stderr.write("bench: --gate needs bench/baseline.json\n");
      return 1;
    }
    const baseline = readJson<BenchResults>(baselinePath);
    const findings = evaluateGate(baseline.suites, results.suites);
    process.stdout.write("\n" + renderGate(findings) + "\n");
    if (findings.some((f) => !f.ok)) return 1;
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`bench: ${errMsg(e)}\n`);
    process.exit(2);
  },
);
