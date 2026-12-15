/**
 * Full local gate (Phase 8 V1). Usage:
 *
 *   npm run gate:all [-- --known bench/known-failures.json]
 *
 * Runs, in order: `npm run typecheck`, `npm run bench -- --gate`, and
 * `npx vitest run packages bench --reporter=json`. Fails on a non-zero exit from the first two,
 * and on any failing test that is not in the committed known-failures file. Entries marked
 * `flaky: true` may fail; they are reported either way. A known (non-flaky) entry that now passes
 * is reported as stale so it can be removed. Step output goes to log files in a temp directory;
 * stdout gets a one-screen summary.
 */
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface KnownFailure {
  file: string;
  /** Full test name: describe titles and the test title joined by " > ". `*` is a wildcard. */
  name: string;
  reason: string;
  /** Date added, YYYY-MM-DD. */
  added: string;
  /** Allowed to fail, but reported. */
  flaky?: boolean;
}

export interface TestFailure {
  file: string;
  name: string;
}

export type Exec = (cmd: string, args: string[], opts: { cwd: string; log?: string }) => Promise<{ code: number; ms: number; output?: string }>;

export const LOAD_ERROR = "(file failed to load)";

interface VitestReport {
  testResults?: {
    name: string;
    status: string;
    assertionResults?: { title: string; ancestorTitles?: string[]; status: string }[];
  }[];
}

export function failuresFromVitest(json: unknown, cwd: string) {
  const r = json as VitestReport;
  const failures: TestFailure[] = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const tr of r.testResults ?? []) {
    const file = relative(cwd, tr.name);
    const as = tr.assertionResults ?? [];
    for (const a of as) {
      if (a.status === "passed") passed++;
      else if (a.status === "failed") {
        failed++;
        failures.push({ file, name: [...(a.ancestorTitles ?? []), a.title].join(" > ") });
      } else skipped++;
    }
    if (tr.status === "failed" && !as.some((a) => a.status === "failed")) {
      failed++;
      failures.push({ file, name: LOAD_ERROR });
    }
  }
  return { failures, passed, failed, skipped, files: (r.testResults ?? []).length };
}

function globToRegExp(glob: string): RegExp {
  const esc = glob.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${esc.join(".*")}$`, "s");
}

export function matchKnown(f: TestFailure, k: KnownFailure): boolean {
  if (f.file !== k.file) return false;
  return k.name.includes("*") ? globToRegExp(k.name).test(f.name) : f.name === k.name;
}

export function classify(failures: TestFailure[], known: KnownFailure[]) {
  const unexpected: TestFailure[] = [];
  const knownHit: { failure: TestFailure; entry: KnownFailure }[] = [];
  const flaky: { failure: TestFailure; entry: KnownFailure }[] = [];
  const used = new Set<KnownFailure>();
  for (const f of failures) {
    const k = known.find((x) => matchKnown(f, x));
    if (!k) unexpected.push(f);
    else {
      used.add(k);
      (k.flaky ? flaky : knownHit).push({ failure: f, entry: k });
    }
  }
  const stale = known.filter((k) => !k.flaky && !used.has(k));
  return { unexpected, known: knownHit, flaky, stale };
}

export function validateKnown(raw: unknown): KnownFailure[] {
  if (!Array.isArray(raw)) throw new Error("known-failures: expected an array of entries");
  return raw.map((e, i) => {
    const k = e as Partial<KnownFailure>;
    for (const field of ["file", "name", "reason", "added"] as const) {
      if (typeof k[field] !== "string" || !k[field]!.trim())
        throw new Error(`known-failures[${i}]: missing ${field}`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(k.added!)) throw new Error(`known-failures[${i}]: added must be YYYY-MM-DD`);
    if (k.flaky !== undefined && typeof k.flaky !== "boolean") throw new Error(`known-failures[${i}]: flaky must be boolean`);
    // A bare "*" hides every failure in the file, a red test's included: name the tests, or say why not.
    if (k.name!.trim() === "*" && !/^whole file:/i.test(k.reason!.trim()))
      throw new Error(`known-failures[${i}]: name "*" hides the whole file ${k.file}; list the flaky tests, or start the reason with "whole file:" and say why it cannot be narrowed`);
    return k as KnownFailure;
  });
}

/** Default exec: run a command, stream its output to a log file. */
export const defaultExec: Exec = (cmd, args, opts) =>
  new Promise((res) => {
    const t0 = Date.now();
    const child = spawn(cmd, args, { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"], env: process.env });
    if (opts.log) {
      const out = createWriteStream(opts.log);
      child.stdout.pipe(out);
      child.stderr.pipe(out);
    } else {
      child.stdout.resume();
      child.stderr.resume();
    }
    child.on("error", () => res({ code: 127, ms: Date.now() - t0 }));
    child.on("close", (code) => res({ code: code ?? 1, ms: Date.now() - t0 }));
  });

export interface GateAllOptions {
  cwd: string;
  exec?: Exec;
  known: KnownFailure[];
  logDir?: string;
}

interface StepResult {
  name: string;
  ok: boolean;
  code: number;
  ms: number;
  note?: string;
  log?: string;
}

const MAX_LIST = 8;

export async function runGateAll(o: GateAllOptions): Promise<{ exitCode: number; summary: string }> {
  const exec = o.exec ?? defaultExec;
  const logDir = o.logDir ?? mkdtempSync(join(tmpdir(), "gate-all-"));
  const steps: StepResult[] = [];

  const plain = async (name: string, cmd: string, args: string[]) => {
    const log = join(logDir, `${name.replace(/\W+/g, "-")}.log`);
    const r = await exec(cmd, args, { cwd: o.cwd, log });
    steps.push({ name, ok: r.code === 0, code: r.code, ms: r.ms, log });
  };
  await plain("typecheck", "npm", ["run", "typecheck"]);
  await plain("bench --gate", "npm", ["run", "bench", "--", "--gate"]);

  const jsonPath = join(logDir, "vitest.json");
  const vlog = join(logDir, "vitest.log");
  const v = await exec("npx", ["vitest", "run", "packages", "bench", "--reporter=json", `--outputFile=${jsonPath}`], {
    cwd: o.cwd,
    log: vlog,
  });
  const lines: string[] = [];
  let tests: ReturnType<typeof failuresFromVitest> | null = null;
  let cls: ReturnType<typeof classify> | null = null;
  const vstep: StepResult = { name: "vitest", ok: false, code: v.code, ms: v.ms, log: vlog };
  if (!existsSync(jsonPath)) vstep.note = `no JSON report (exit ${v.code})`;
  else {
    try {
      tests = failuresFromVitest(JSON.parse(readFileSync(jsonPath, "utf8")), o.cwd);
      cls = classify(tests.failures, o.known);
      if (cls.unexpected.length) vstep.note = `${cls.unexpected.length} unexpected failure(s)`;
      else if (v.code !== 0 && tests.failures.length === 0) vstep.note = `exited ${v.code} with no failing test (crash or unhandled error)`;
      else vstep.ok = true;
    } catch (e) {
      vstep.note = `unreadable JSON report: ${(e as Error).message}`;
    }
  }
  steps.push(vstep);

  const pass = steps.every((s) => s.ok);
  const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  lines.push(`gate-all: ${pass ? "PASS" : "FAIL"}`);
  for (const s of steps)
    lines.push(`  ${s.name.padEnd(13)} ${s.ok ? "PASS" : "FAIL"}  exit ${s.code}  ${secs(s.ms).padStart(7)}${s.note ? `  ${s.note}` : ""}`);
  if (tests)
    lines.push(`  tests: ${tests.passed} passed, ${tests.failed} failed, ${tests.skipped} skipped, in ${tests.files} files`);
  if (cls) {
    const list = (title: string, xs: { file: string; name: string; extra?: string }[]) => {
      if (!xs.length) return;
      lines.push(`  ${title} (${xs.length}):`);
      for (const x of xs.slice(0, MAX_LIST)) lines.push(`    - ${x.file} > ${x.name}${x.extra ? `  [${x.extra}]` : ""}`);
      if (xs.length > MAX_LIST) lines.push(`    ... ${xs.length - MAX_LIST} more (see ${jsonPath})`);
    };
    list("UNEXPECTED failures", cls.unexpected);
    list("known failures", cls.known.map((k) => ({ ...k.failure, extra: k.entry.reason })));
    list("flaky failures (allowed)", cls.flaky.map((k) => ({ ...k.failure, extra: k.entry.reason })));
    list("stale known entries (now pass; remove them)", cls.stale);
  }
  lines.push(`  logs: ${logDir}`);
  return { exitCode: pass ? 0 : 1, summary: lines.join("\n") + "\n" };
}

export const DEFAULT_KNOWN = "bench/known-failures.json";

export async function main(argv: string[]): Promise<number> {
  let knownPath = DEFAULT_KNOWN;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--known") knownPath = argv[++i] ?? knownPath;
    else throw new Error(`unknown argument ${argv[i]}\nusage: gate-all.ts [--known <file>]`);
  }
  const cwd = resolve(fileURLToPath(import.meta.url), "../../..");
  const known = validateKnown(JSON.parse(readFileSync(resolve(cwd, knownPath), "utf8")));
  process.stderr.write("gate-all: typecheck, bench --gate, vitest (this takes a while)\n");
  const r = await runGateAll({ cwd, known });
  process.stdout.write(r.summary);
  return r.exitCode;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: Error) => {
      console.error(e.message);
      process.exit(2);
    },
  );
}
