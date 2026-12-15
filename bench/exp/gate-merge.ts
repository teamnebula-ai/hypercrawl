/**
 * The pre-merge gate the orchestrator runs (Phase 8 V1). Usage:
 *
 *   npm run gate:merge -- --range <base>..<head> [--allow <sha>=<reason>]... [--jobs N] [--skip-gate-all]
 *
 * Runs scan-diff and check-red-first over the range, then gate-all on the current checkout (which
 * should be the merge candidate). Every step runs even if an earlier one fails, so one pass shows
 * everything to fix. Exit 1 if any step fails.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { main as checkRedFirst } from "./check-red-first.js";
import { DEFAULT_KNOWN, runGateAll, validateKnown } from "./gate-all.js";
import { main as scanDiff } from "./scan-diff.js";

export interface MergeStep {
  name: string;
  run: () => Promise<{ exitCode: number; report: string }>;
}

export interface Args {
  range: string;
  allow: string[];
  jobs: number;
  skipGateAll: boolean;
}

const USAGE = "usage: gate-merge.ts --range <base>..<head> [--allow <sha>=<reason>]... [--jobs N] [--skip-gate-all]";

export function parseArgs(argv: string[]): Args {
  const a: Args = { range: "", allow: [], jobs: 3, skipGateAll: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]!;
    const v = () => {
      const x = argv[++i];
      if (x === undefined) throw new Error(`${k} needs a value\n${USAGE}`);
      return x;
    };
    if (k === "--range") a.range = v();
    else if (k === "--allow") a.allow.push(v());
    else if (k === "--jobs") a.jobs = Number(v());
    else if (k === "--skip-gate-all") a.skipGateAll = true;
    else throw new Error(`unknown argument ${k}\n${USAGE}`);
  }
  if (!a.range) throw new Error(`--range is required\n${USAGE}`);
  return a;
}

export function defaultSteps(args: Args, cwd: string): MergeStep[] {
  const steps: MergeStep[] = [
    {
      name: "scan-diff",
      run: async () => {
        const r = scanDiff(["--range", args.range], cwd);
        return { exitCode: r.exitCode, report: r.markdown };
      },
    },
    {
      name: "check-red-first",
      run: async () => {
        const argv = ["--range", args.range, "--jobs", String(args.jobs)];
        for (const x of args.allow) argv.push("--allow", x);
        const r = await checkRedFirst(argv, cwd);
        return { exitCode: r.exitCode, report: r.markdown };
      },
    },
  ];
  if (!args.skipGateAll)
    steps.push({
      name: "gate-all",
      run: async () => {
        const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).trim();
        const known = validateKnown(JSON.parse(readFileSync(resolve(repo, DEFAULT_KNOWN), "utf8")));
        const r = await runGateAll({ cwd: repo, known });
        return { exitCode: r.exitCode, report: r.summary };
      },
    });
  return steps;
}

export async function runGateMerge(range: string, steps: MergeStep[]): Promise<{ exitCode: number; report: string }> {
  const results: { name: string; ok: boolean; report: string }[] = [];
  for (const s of steps) {
    process.stderr.write(`gate:merge: ${s.name}\n`);
    try {
      const r = await s.run();
      results.push({ name: s.name, ok: r.exitCode === 0, report: r.report });
    } catch (e) {
      results.push({ name: s.name, ok: false, report: `error: ${(e as Error).message}\n` });
    }
  }
  const pass = results.every((r) => r.ok);
  const out: string[] = [];
  for (const r of results) out.push(`### ${r.name}: ${r.ok ? "PASS" : "FAIL"}`, "", r.report.trimEnd(), "");
  out.push(`gate:merge ${range}: ${pass ? "PASS" : "FAIL"}`);
  for (const r of results) out.push(`  ${r.name.padEnd(16)} ${r.ok ? "PASS" : "FAIL"}`);
  return { exitCode: pass ? 0 : 1, report: out.join("\n") + "\n" };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  (async () => {
    const args = parseArgs(process.argv.slice(2));
    const r = await runGateMerge(args.range, defaultSteps(args, process.cwd()));
    process.stdout.write(r.report);
    process.exit(r.exitCode);
  })().catch((e: Error) => {
    console.error(e.message);
    process.exit(2);
  });
}
