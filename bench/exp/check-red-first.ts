/**
 * Test-first rule check over a commit range (Phase 8 V1). Usage:
 *
 *   npx tsx bench/exp/check-red-first.ts --range <base>..<head> [--allow <sha>=<reason>]... [--jobs 3]
 *                                        [--timeout-s 600] [--node-modules <dir>] [--known <file>] [--no-deep]
 *
 * A red commit's subject starts with `test` or carries `(failing)` / `(red)`. For each red:
 *  - it must touch only test files (`*.test.ts`, fixtures, goldens, test helpers);
 *  - the test files it adds or changes must fail at the red commit;
 *  - they must pass at its green: the next non-red, non-merge descendant that touches one of the
 *    red's packages; and the green must not edit them.
 * A behaviour commit (feat/fix/perf/tune) that changes code under packages/ or bench/ needs a red
 * that really failed. For those without one, the package tests that name the changed modules are
 * run at the parent and at the commit; a test that broke there, or that was already failing and
 * got fixed, is traced back along the first-parent chain to the commit that broke it.
 *
 * Failures listed in bench/known-failures.json (machine-only or flaky) do not count.
 * Tests run only in temporary git worktrees (one per job); the caller's tree is never checked out
 * or modified. Prints a markdown report; exit 1 on any violation not covered by --allow.
 */
import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  lstatSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_KNOWN, type KnownFailure, LOAD_ERROR, matchKnown, validateKnown } from "./gate-all.js";

export type Outcome = "pass" | "fail" | "skip" | "missing" | "error";

export interface TestRunner {
  /** Run the given repo-relative test files at `sha`; one outcome per file. */
  run(sha: string, files: string[]): Promise<Record<string, Outcome>>;
  close(): Promise<void>;
}

export type Kind =
  | "red-touches-product"
  | "red-passes"
  | "red-without-green"
  | "green-fails"
  | "green-edits-red-test"
  | "no-red"
  | "shipped-failing-test"
  | "unverified";

export interface Violation {
  sha: string;
  subject: string;
  kind: Kind;
  detail: string;
  /** Set when an --allow entry covers this commit; the reason is printed. */
  allowed?: string;
}

export interface Pair {
  red: string;
  green: string | null;
  tests: string[];
  failedAtRed: boolean;
}

export interface CheckResult {
  range: string;
  commits: number;
  reds: number;
  pairs: Pair[];
  violations: Violation[];
  exitCode: number;
}

interface FileChange {
  status: string;
  path: string;
}

export interface Commit {
  sha: string;
  parents: string[];
  subject: string;
  files: FileChange[];
}

// ---------------------------------------------------------------------------------------------
// Classifiers

/** Red by this repo's conventions: `test...` subjects, or an explicit `(failing)` / `(red)` mark. */
export function isRedSubject(subject: string): boolean {
  return /^test(\(|:|\s|!)/.test(subject) || /\((failing|red)\)/i.test(subject);
}

/** Commit types that change behaviour and therefore need a red first. */
export function isBehaviourSubject(subject: string): boolean {
  return /^(feat|fix|perf|tune)(\(|:|!)/.test(subject);
}

export function isRunnableTest(p: string): boolean {
  return /\.(test|spec)\.[cm]?tsx?$/.test(p);
}

/** Test files, fixtures, goldens, snapshots and test helpers. */
export function isTestPath(p: string): boolean {
  if (isRunnableTest(p)) return true;
  if (/(^|\/)(__fixtures__|fixtures?|goldens?|__snapshots__|testdata|__tests__)\//.test(p)) return true;
  if (/\.test-util\.[cm]?ts$/.test(p)) return true;
  if (/(^|[/._-])test-helpers?\.[cm]?ts$/.test(p)) return true;
  if (/\.(snap|golden)$/.test(p) || /\.golden\.\w+$/.test(p)) return true;
  return false;
}

/** packages/<name>/... -> <name>; bench/<sub>/... -> bench/<sub>; else null. */
export function packageOf(p: string): string | null {
  const m = /^packages\/([^/]+)\//.exec(p);
  if (m) return m[1]!;
  const b = /^bench\/([^/]+)\//.exec(p);
  if (b) return `bench/${b[1]}`;
  return null;
}

function isCodePath(p: string): boolean {
  return /\.[cm]?[jt]sx?$/.test(p) && (p.startsWith("packages/") || p.startsWith("bench/"));
}

// ---------------------------------------------------------------------------------------------
// Git

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function gitOk(repo: string, args: string[]): boolean {
  try {
    execFileSync("git", args, { cwd: repo, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function loadCommits(repo: string, range: string): Commit[] {
  const out = git(repo, ["log", "--reverse", "--topo-order", "--format=%x1e%H%x1f%P%x1f%s", range]);
  const commits: Commit[] = [];
  for (const rec of out.split("\x1e")) {
    if (!rec.trim()) continue;
    const [sha, parents, subject] = rec.trim().split("\x1f") as [string, string, string];
    const ps = parents ? parents.split(" ") : [];
    let files: FileChange[] = [];
    if (ps.length <= 1) {
      const raw = git(repo, ["diff-tree", "--no-commit-id", "-r", "--no-renames", "--name-status", "--root", sha]);
      files = raw
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const [status, path] = l.split("\t") as [string, string];
          return { status, path };
        });
    }
    commits.push({ sha, parents: ps, subject, files });
  }
  return commits;
}

function short(sha: string): string {
  return sha.slice(0, 7);
}

// ---------------------------------------------------------------------------------------------
// Check

export interface CheckOptions {
  repo: string;
  range: string;
  runner: TestRunner;
  allow: Map<string, string>;
  /** Run package tests for behaviour commits without a red (default true). */
  deep?: boolean;
  log?: (msg: string) => void;
}

export async function checkRange(opts: CheckOptions): Promise<CheckResult> {
  const { repo, range, runner } = opts;
  const log = opts.log ?? (() => {});
  const deep = opts.deep ?? true;
  if (!range.includes("..")) throw new Error(`--range must be <base>..<head>, got ${range}`);
  const baseRef = range.split("..")[0]!;
  const base = git(repo, ["rev-parse", baseRef]).trim();
  const commits = loadCommits(repo, range);
  const index = new Map(commits.map((c, i) => [c.sha, i]));
  const violations: Violation[] = [];
  const seen = new Set<string>();
  const add = (c: { sha: string; subject: string }, kind: Kind, detail: string, key = "") => {
    const k = `${c.sha} ${kind} ${key}`;
    if (seen.has(k)) return;
    seen.add(k);
    violations.push({ sha: c.sha, subject: c.subject, kind, detail });
  };
  const subjectOf = (sha: string): string =>
    commits[index.get(sha) ?? -1]?.subject ?? git(repo, ["log", "-1", "--format=%s", sha]).trim();

  const ancestorCache = new Map<string, boolean>();
  const isAncestor = (a: string, b: string): boolean => {
    const k = `${a} ${b}`;
    let v = ancestorCache.get(k);
    if (v === undefined) {
      v = gitOk(repo, ["merge-base", "--is-ancestor", a, b]);
      ancestorCache.set(k, v);
    }
    return v;
  };

  const exists = (sha: string, p: string) => gitOk(repo, ["cat-file", "-e", `${sha}:${p}`]);

  /** First commit on the first-parent chain base..bad where `file` fails (bad is known to fail). */
  const bisectCache = new Map<string, Promise<string>>();
  const findIntroducer = (file: string, bad: string): Promise<string> => {
    const key = `${file} ${bad}`;
    let p = bisectCache.get(key);
    if (!p) {
      p = (async () => {
        const chain = git(repo, ["rev-list", "--first-parent", "--reverse", `${base}..${bad}`]).split("\n").filter(Boolean);
        let lo = -1; // index known good (-1 = base, assumed good)
        let hi = chain.length - 1; // index known bad
        while (hi - lo > 1) {
          const mid = (lo + hi) >> 1;
          const sha = chain[mid]!;
          const o = exists(sha, file) ? (await runner.run(sha, [file]))[file] : "missing";
          if (o === "fail" || o === "error") hi = mid;
          else lo = mid;
        }
        return chain[hi] ?? bad;
      })();
      bisectCache.set(key, p);
    }
    return p;
  };

  /** Records who broke `file`; returns a short label. A red that added the failing test is not a shipped failure. */
  const shipped = async (file: string, bad: string, fixer: string): Promise<string> => {
    const intro = await findIntroducer(file, bad);
    const c = commits[index.get(intro) ?? -1];
    if (c && isRedSubject(c.subject) && c.files.some((f) => f.path === file)) return `red ${short(intro)}`;
    add(
      { sha: intro, subject: subjectOf(intro) },
      "shipped-failing-test",
      `${file} fails from here until ${short(fixer)}`,
      file,
    );
    return short(intro);
  };

  // Reds and their greens.
  const reds = commits.filter((c) => c.parents.length <= 1 && isRedSubject(c.subject));
  const coveredGreens = new Set<string>();
  const pairs: Pair[] = [];
  log(`check-red-first: ${commits.length} commits, ${reds.length} red`);

  await Promise.all(
    reds.map(async (red) => {
      const nonTest = red.files.filter((f) => !isTestPath(f.path));
      if (nonTest.length)
        add(red, "red-touches-product", `non-test files: ${nonTest.map((f) => f.path).join(", ")}`);
      const tests = red.files.filter((f) => f.status !== "D" && isRunnableTest(f.path)).map((f) => f.path);
      const pkgs = new Set(red.files.map((f) => packageOf(f.path)).filter((p): p is string => p !== null));
      const start = index.get(red.sha)!;
      let green: Commit | null = null;
      for (let i = start + 1; i < commits.length; i++) {
        const c = commits[i]!;
        if (c.parents.length > 1 || isRedSubject(c.subject)) continue;
        if (!c.files.some((f) => pkgs.has(packageOf(f.path) ?? ""))) continue;
        if (!isAncestor(red.sha, c.sha)) continue;
        green = c;
        break;
      }
      const pair: Pair = { red: red.sha, green: green?.sha ?? null, tests, failedAtRed: false };
      pairs.push(pair);
      if (!tests.length) {
        add(red, "unverified", "no runnable test file in the commit (fixtures or helpers only)");
      } else {
        const atRed = await runner.run(red.sha, tests);
        const failing = tests.filter((t) => atRed[t] === "fail");
        const passing = tests.filter((t) => atRed[t] === "pass");
        const odd = tests.filter((t) => !["fail", "pass"].includes(atRed[t]!));
        if (odd.length) add(red, "unverified", odd.map((t) => `${t}: ${atRed[t]} at red`).join("; "), "red-odd");
        pair.failedAtRed = failing.length > 0;
        if (passing.length) {
          const parent = red.parents[0];
          const notes: string[] = [];
          if (parent) {
            const atParent = await runner.run(parent, passing.filter((t) => exists(parent, t)));
            for (const t of passing) {
              if (atParent[t] === "fail") {
                const intro = await shipped(t, parent, red.sha);
                notes.push(`${t} passes here but already failed at the parent (first failed at ${intro})`);
              } else notes.push(`${t} passes at the red commit`);
            }
          } else for (const t of passing) notes.push(`${t} passes at the red commit`);
          add(red, "red-passes", notes.join("; "));
        }
      }
      if (!green) {
        add(red, "red-without-green", `no later non-red commit touches ${[...pkgs].join(", ") || "its files"}`);
        return;
      }
      if (pair.failedAtRed) coveredGreens.add(green.sha);
      const edited = green.files.filter((f) => red.files.some((r) => r.path === f.path) && isTestPath(f.path));
      if (edited.length)
        add(green, "green-edits-red-test", `edits ${edited.map((f) => f.path).join(", ")} from ${short(red.sha)}`, red.sha);
      const live = tests.filter((t) => exists(green!.sha, t));
      if (live.length) {
        const atGreen = await runner.run(green.sha, live);
        const bad = live.filter((t) => atGreen[t] !== "pass" && atGreen[t] !== "skip");
        if (bad.length)
          add(green, "green-fails", `${bad.map((t) => `${t}: ${atGreen[t]}`).join("; ")} (red ${short(red.sha)})`, red.sha);
      }
    }),
  );

  // Behaviour commits without a red that failed.
  const lone = commits.filter(
    (c) =>
      c.parents.length <= 1 &&
      !isRedSubject(c.subject) &&
      isBehaviourSubject(c.subject) &&
      !coveredGreens.has(c.sha) &&
      c.files.some((f) => isCodePath(f.path) && !isTestPath(f.path)),
  );
  await Promise.all(
    lone.map(async (c) => {
      const changed = c.files.filter((f) => isCodePath(f.path) && !isTestPath(f.path));
      add(c, "no-red", `changes ${changed.map((f) => f.path).join(", ")} with no failing test first`);
      const parent = c.parents[0];
      if (!deep || !parent) return;
      const related = relatedTests(repo, c.sha, changed.map((f) => f.path));
      const runnable = related.filter((t) => exists(parent, t));
      if (!runnable.length) return;
      const [before, after] = await Promise.all([runner.run(parent, runnable), runner.run(c.sha, runnable)]);
      for (const t of runnable) {
        if (before[t] === "pass" && after[t] === "fail")
          add(c, "shipped-failing-test", `${t} passed at the parent and fails here`, t);
        if (before[t] === "fail" && after[t] === "pass") {
          const intro = await shipped(t, parent, c.sha);
          const v = violations.find((x) => x.sha === c.sha && x.kind === "no-red");
          if (v) v.detail += `; fixes ${t}, failing since ${intro}`;
        }
      }
    }),
  );

  for (const v of violations) {
    for (const [k, reason] of opts.allow) {
      if (v.sha.startsWith(k) || k.startsWith(v.sha)) v.allowed = reason;
    }
  }
  const order = (sha: string) => index.get(sha) ?? -1;
  violations.sort((a, b) => order(a.sha) - order(b.sha) || a.kind.localeCompare(b.kind));
  pairs.sort((a, b) => order(a.red) - order(b.red));
  const failing = violations.some((v) => !v.allowed && v.kind !== "unverified");
  return { range, commits: commits.length, reds: reds.length, pairs, violations, exitCode: failing ? 1 : 0 };
}

const escapeRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Tests that exercise the changed modules (at most 12): in the same package, a test named after a
 * changed module or importing it by path; in other packages, a test that imports the changed
 * package by name and mentions a changed module as a word.
 */
function relatedTests(repo: string, sha: string, changed: string[]): string[] {
  const out = new Set<string>();
  const allTests = git(repo, ["ls-tree", "-r", "--name-only", sha, "--", "packages", "bench"]).split("\n").filter(isRunnableTest);
  for (const pkgDir of new Set(changed.map((p) => p.split("/").slice(0, 2).join("/")))) {
    const names = changed
      .filter((p) => p.startsWith(`${pkgDir}/`))
      .map((p) => p.split("/").pop()!.replace(/\.[cm]?[jt]sx?$/, ""))
      .filter((n) => n !== "index" && n.length > 2);
    if (!names.length) continue;
    let pkgName = pkgDir.startsWith("packages/") ? `@hypercrawl/${pkgDir.split("/")[1]}` : null;
    try {
      const pj = JSON.parse(git(repo, ["show", `${sha}:${pkgDir}/package.json`])) as { name?: string };
      if (pj.name) pkgName = pj.name;
    } catch {
      /* no package.json: keep the default name */
    }
    const byPath = new RegExp(`['"/](${names.map(escapeRe).join("|")})(\\.js)?['"]`);
    const byWord = new RegExp(`\\b(${names.map(escapeRe).join("|")})\\b`, "i");
    for (const f of allTests) {
      const own = f.split("/").pop()!.replace(/\.(test|spec)\.[cm]?tsx?$/, "");
      const same = f.startsWith(`${pkgDir}/`);
      if (same && names.includes(own)) {
        out.add(f);
        continue;
      }
      const body = git(repo, ["show", `${sha}:${f}`]);
      if (same ? byPath.test(body) : pkgName !== null && body.includes(pkgName) && byWord.test(body)) out.add(f);
    }
  }
  return [...out].slice(0, 12);
}

// ---------------------------------------------------------------------------------------------
// Report

function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

export function renderReport(r: CheckResult): string {
  const lines: string[] = [];
  const errors = r.violations.filter((v) => !v.allowed && v.kind !== "unverified");
  const allowed = r.violations.filter((v) => v.allowed);
  const warns = r.violations.filter((v) => !v.allowed && v.kind === "unverified");
  lines.push(`## check-red-first ${r.range}`);
  lines.push("");
  lines.push(
    `${r.commits} commits, ${r.reds} red, ${r.pairs.filter((p) => p.green).length} paired. ` +
      `${errors.length} violations, ${allowed.length} allowed, ${warns.length} unverified.`,
  );
  lines.push("");
  if (!r.violations.length) {
    lines.push("No deviations found.");
    return lines.join("\n") + "\n";
  }
  lines.push("| commit | subject | kind | detail | allowed |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const v of r.violations) {
    const subj = v.subject.length > 70 ? `${v.subject.slice(0, 67)}...` : v.subject;
    lines.push(`| ${short(v.sha)} | ${cell(subj)} | ${v.kind} | ${cell(v.detail)} | ${v.allowed ? cell(v.allowed) : ""} |`);
  }
  lines.push("");
  lines.push(`Result: ${r.exitCode === 0 ? "PASS" : "FAIL"}`);
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------------------------
// Worktree runner

export interface WorktreeRunnerOptions {
  repo: string;
  /** node_modules to link into each worktree (workspace packages are linked to the worktree's own). */
  nodeModules: string;
  jobs?: number;
  timeoutMs?: number;
  log?: (msg: string) => void;
  /** Failures to ignore (machine-only and flaky tests from bench/known-failures.json). */
  known?: KnownFailure[];
}

export class WorktreeRunner implements TestRunner {
  private readonly repo: string;
  private readonly nodeModules: string;
  private readonly jobs: number;
  private readonly timeoutMs: number;
  private readonly log: (msg: string) => void;
  private readonly known: KnownFailure[];
  private readonly free: string[] = [];
  private readonly all: string[] = [];
  private readonly waiters: ((wt: string) => void)[] = [];
  private readonly cache = new Map<string, Promise<Record<string, Outcome>>>();
  private readonly root: string;
  runs = 0;

  constructor(o: WorktreeRunnerOptions) {
    this.repo = realpathSync(o.repo);
    this.nodeModules = realpathSync(o.nodeModules);
    this.jobs = Math.max(1, o.jobs ?? 1);
    this.timeoutMs = o.timeoutMs ?? 600_000;
    this.log = o.log ?? (() => {});
    this.known = o.known ?? [];
    this.root = realpathSync(mkdtempSync(join(tmpdir(), "check-red-first-")));
  }

  run(sha: string, files: string[]): Promise<Record<string, Outcome>> {
    const uniq = [...new Set(files)].sort();
    if (!uniq.length) return Promise.resolve({});
    const key = `${sha} ${uniq.join(" ")}`;
    let p = this.cache.get(key);
    if (!p) {
      p = this.runUncached(sha, uniq);
      this.cache.set(key, p);
    }
    return p;
  }

  private async acquire(): Promise<string> {
    const wt = this.free.pop();
    if (wt) return wt;
    if (this.all.length < this.jobs) {
      const dir = join(this.root, `wt${this.all.length}`);
      this.all.push(dir);
      git(this.repo, ["worktree", "add", "--detach", "-f", dir, "HEAD"]);
      mkdirSync(join(dir, "node_modules"), { recursive: true });
      return dir;
    }
    return new Promise((res) => this.waiters.push(res));
  }

  private release(wt: string): void {
    const w = this.waiters.shift();
    if (w) w(wt);
    else this.free.push(wt);
  }

  private async runUncached(sha: string, files: string[]): Promise<Record<string, Outcome>> {
    const wt = await this.acquire();
    try {
      git(wt, ["checkout", "-q", "--detach", "-f", sha]);
      git(wt, ["clean", "-fdq", "-e", "node_modules"]);
      this.link(wt);
      const out: Record<string, Outcome> = {};
      const present = files.filter((f) => existsSync(join(wt, f)));
      for (const f of files) if (!present.includes(f)) out[f] = "missing";
      if (!present.length) return out;
      this.runs++;
      this.log(`  run ${short(sha)} ${present.join(" ")}`);
      Object.assign(out, await this.vitest(wt, present));
      return out;
    } finally {
      this.release(wt);
    }
  }

  /** Link node_modules into the worktree; workspace packages point at the worktree's own sources. */
  private link(wt: string): void {
    const nm = join(wt, "node_modules");
    const workspace = new Map<string, string>();
    const pkgRoot = join(wt, "packages");
    if (existsSync(pkgRoot)) {
      for (const d of readdirSync(pkgRoot)) {
        const pj = join(pkgRoot, d, "package.json");
        if (!existsSync(pj)) continue;
        try {
          const name = (JSON.parse(readFileSync(pj, "utf8")) as { name?: string }).name;
          if (name) workspace.set(name, join(pkgRoot, d));
        } catch {
          /* ignore malformed package.json */
        }
        // Per-package node_modules (nested installs) from the source checkout.
        const srcNested = join(this.repo, "packages", d, "node_modules");
        const dstNested = join(pkgRoot, d, "node_modules");
        if (existsSync(srcNested) && !exists(dstNested)) symlinkSync(realpathSync(srcNested), dstNested);
      }
    }
    const place = (name: string, target: string) => {
      const dst = join(nm, name);
      if (exists(dst)) {
        if (lstatSync(dst).isSymbolicLink()) rmSync(dst);
        else return;
      }
      mkdirSync(join(dst, ".."), { recursive: true });
      symlinkSync(target, dst);
    };
    for (const entry of readdirSync(this.nodeModules)) {
      const src = join(this.nodeModules, entry);
      if (entry.startsWith("@")) {
        for (const sub of readdirSync(src)) {
          const name = `${entry}/${sub}`;
          if (workspace.has(name)) continue;
          if (!exists(join(nm, name))) place(name, join(src, sub));
        }
      } else if (!workspace.has(entry) && !exists(join(nm, entry))) {
        place(entry, src);
      }
    }
    for (const [name, dir] of workspace) place(name, dir);
  }

  private vitest(wt: string, files: string[]): Promise<Record<string, Outcome>> {
    const entry = join(this.nodeModules, "vitest", "vitest.mjs");
    const outFile = join(this.root, `out-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
    return new Promise((res) => {
      execFile(
        process.execPath,
        [entry, "run", "--reporter=json", `--outputFile=${outFile}`, ...files],
        { cwd: wt, timeout: this.timeoutMs, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, CI: "1" } },
        () => {
          const out: Record<string, Outcome> = {};
          for (const f of files) out[f] = "error";
          try {
            const json = JSON.parse(readFileSync(outFile, "utf8")) as VitestJson;
            for (const tr of json.testResults ?? []) {
              const rel = relative(wt, tr.name);
              const f = files.find((x) => x === rel || tr.name.endsWith(`/${x}`));
              if (f) out[f] = fileOutcome(tr, f, this.known);
            }
            rmSync(outFile, { force: true });
          } catch {
            /* no report: every file stays "error" */
          }
          res(out);
        },
      );
    });
  }

  async close(): Promise<void> {
    for (const wt of this.all) {
      try {
        git(this.repo, ["worktree", "remove", "--force", wt]);
      } catch {
        /* fall through to prune */
      }
    }
    try {
      git(this.repo, ["worktree", "prune"]);
    } catch {
      /* ignore */
    }
    rmSync(this.root, { recursive: true, force: true });
  }
}

function exists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

export interface VitestJson {
  testResults?: {
    name: string;
    status: string;
    message?: string;
    assertionResults?: { status: string; title: string; ancestorTitles?: string[]; fullName?: string }[];
  }[];
}

function fileOutcome(tr: NonNullable<VitestJson["testResults"]>[number], file: string, known: KnownFailure[]): Outcome {
  const isKnown = (name: string) => known.some((k) => matchKnown({ file, name }, k));
  const a = (tr.assertionResults ?? []).filter(
    (x) => x.status !== "failed" || !isKnown([...(x.ancestorTitles ?? []), x.title].join(" > ")),
  );
  if (a.some((x) => x.status === "failed")) return "fail";
  const loadError = tr.status === "failed" && !(tr.assertionResults ?? []).some((x) => x.status === "failed");
  if (loadError && !isKnown(LOAD_ERROR)) return "fail";
  if (a.some((x) => x.status === "passed")) return "pass";
  return "skip";
}

// ---------------------------------------------------------------------------------------------
// CLI

export interface Args {
  range: string;
  allow: Map<string, string>;
  jobs: number;
  timeoutS: number;
  nodeModules?: string;
  deep: boolean;
  /** Known-failures file, relative to the repo root (missing file = none). */
  known: string;
}

export const USAGE =
  "usage: check-red-first.ts --range <base>..<head> [--allow <sha>=<reason>]... [--jobs N] [--timeout-s S] [--node-modules DIR] [--known FILE] [--no-deep]";

export function parseArgs(argv: string[]): Args {
  const a: Args = { range: "", allow: new Map(), jobs: 3, timeoutS: 600, deep: true, known: DEFAULT_KNOWN };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]!;
    const v = () => {
      const x = argv[++i];
      if (x === undefined) throw new Error(`${k} needs a value\n${USAGE}`);
      return x;
    };
    if (k === "--range") a.range = v();
    else if (k === "--allow") {
      const raw = v();
      const m = /^([0-9a-f]{4,40})\s*[=:]\s*(.+)$/i.exec(raw);
      if (!m || !m[2]!.trim()) throw new Error(`--allow needs <sha>=<reason>, got "${raw}" (a reason is required)`);
      a.allow.set(m[1]!.toLowerCase(), m[2]!.trim());
    } else if (k === "--jobs") a.jobs = Number(v());
    else if (k === "--timeout-s") a.timeoutS = Number(v());
    else if (k === "--node-modules") a.nodeModules = v();
    else if (k === "--no-deep") a.deep = false;
    else if (k === "--known") a.known = v();
    else if (k === "--help" || k === "-h") throw new Error(USAGE);
    else throw new Error(`unknown argument ${k}\n${USAGE}`);
  }
  if (!a.range) throw new Error(`--range is required\n${USAGE}`);
  return a;
}

export async function main(argv: string[], cwd = process.cwd()): Promise<{ exitCode: number; markdown: string }> {
  const args = parseArgs(argv);
  const repo = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  const log = (m: string) => process.stderr.write(`${m}\n`);
  const knownPath = resolve(repo, args.known);
  const known = existsSync(knownPath) ? validateKnown(JSON.parse(readFileSync(knownPath, "utf8"))) : [];
  const runner = new WorktreeRunner({
    repo,
    nodeModules: args.nodeModules ?? join(repo, "node_modules"),
    jobs: args.jobs,
    timeoutMs: args.timeoutS * 1000,
    log,
    known,
  });
  const cleanup = () => {
    void runner.close().finally(() => process.exit(130));
  };
  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);
  try {
    const res = await checkRange({ repo, range: args.range, runner, allow: args.allow, deep: args.deep, log });
    log(`check-red-first: ${runner.runs} vitest runs`);
    return { exitCode: res.exitCode, markdown: renderReport(res) };
  } finally {
    process.removeListener("SIGINT", cleanup);
    process.removeListener("SIGTERM", cleanup);
    await runner.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).then(
    (r) => {
      process.stdout.write(r.markdown);
      process.exit(r.exitCode);
    },
    (e: Error) => {
      console.error(e.message);
      process.exit(2);
    },
  );
}
