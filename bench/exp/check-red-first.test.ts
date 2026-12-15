import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  checkRange,
  isBehaviourSubject,
  isRedSubject,
  isRunnableTest,
  isTestPath,
  packageOf,
  parseArgs,
  renderReport,
  type Outcome,
  type TestRunner,
  WorktreeRunner,
} from "./check-red-first.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).trim();
}

/** A throwaway repo; `commit` writes files (null deletes) and returns the new sha. */
function mkRepo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "crf-repo-")));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "commit.gpgsign", "false");
  const commit = (subject: string, files: Record<string, string | null>): string => {
    for (const [p, body] of Object.entries(files)) {
      const abs = join(dir, p);
      if (body === null) rmSync(abs, { force: true });
      else {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, body);
      }
    }
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "--allow-empty", "-m", subject);
    return git(dir, "rev-parse", "HEAD");
  };
  return { dir, commit };
}

/**
 * Fake runner: a test file is a list of `expect <path> has <text>` lines; it passes when every
 * named file exists at the commit and contains its text. No vitest needed for the logic tests.
 */
function fakeRunner(dir: string): TestRunner & { calls: string[] } {
  const calls: string[] = [];
  const show = (sha: string, p: string): string | null => {
    try {
      return execFileSync("git", ["show", `${sha}:${p}`], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return null;
    }
  };
  return {
    calls,
    async run(sha: string, files: string[]) {
      calls.push(`${sha.slice(0, 7)} ${files.join(",")}`);
      const out: Record<string, Outcome> = {};
      for (const f of files) {
        const body = show(sha, f);
        if (body === null) {
          out[f] = "missing";
          continue;
        }
        let ok = true;
        for (const m of body.matchAll(/^expect (\S+) has (.+)$/gm)) {
          const target = show(sha, m[1]!);
          if (target === null || !target.includes(m[2]!)) ok = false;
        }
        for (const m of body.matchAll(/^expect-same (\S+) (\S+)$/gm)) {
          if (show(sha, m[1]!) !== show(sha, m[2]!)) ok = false;
        }
        out[f] = ok ? "pass" : "fail";
      }
      return out;
    },
    async close() {},
  };
}

describe("classifiers", () => {
  it("knows red subjects by the repo's conventions", () => {
    expect(isRedSubject("test(core): x (failing)")).toBe(true);
    expect(isRedSubject("test: video frame capture must keep to the budget")).toBe(true);
    expect(isRedSubject("test(bench/ab): parser (red)")).toBe(true);
    expect(isRedSubject("feat(x): y (failing)")).toBe(true);
    expect(isRedSubject("feat(bench/ab): parser (green)")).toBe(false);
    expect(isRedSubject("chore(bench): redact local paths")).toBe(false);
    expect(isRedSubject("docs,test: identities")).toBe(false);
    expect(isRedSubject("testing: nope")).toBe(false);
  });

  it("knows test files, fixtures and goldens", () => {
    for (const p of [
      "packages/core/src/a.test.ts",
      "bench/exp/check-red-first.test.ts",
      "packages/scripts/src/__fixtures__/sites/x-site.ts",
      "packages/mcp-server/src/__fixtures__/flag-off-tools.json",
      "packages/scripts/src/chromium-test-helpers.ts",
      "bench/exp/fixtures.test-util.ts",
      "bench/fixtures/page.html",
      "packages/x/src/__snapshots__/a.test.ts.snap",
      "packages/x/src/goldens/a.json",
    ])
      expect(isTestPath(p), p).toBe(true);
    for (const p of ["packages/core/src/a.ts", "docs/x.md", "package.json", "packages/router/tsconfig.json"])
      expect(isTestPath(p), p).toBe(false);
    expect(isRunnableTest("packages/core/src/a.test.ts")).toBe(true);
    expect(isRunnableTest("packages/scripts/src/__fixtures__/x.ts")).toBe(false);
  });

  it("maps paths to packages and subjects to behaviour changes", () => {
    expect(packageOf("packages/core/src/a.ts")).toBe("core");
    expect(packageOf("bench/exp/h2h/x.ts")).toBe("bench/exp");
    expect(packageOf("docs/a.md")).toBe(null);
    expect(isBehaviourSubject("fix(mcp): rename x")).toBe(true);
    expect(isBehaviourSubject("tune(browser): light think")).toBe(true);
    expect(isBehaviourSubject("perf(mcp): trim")).toBe(true);
    expect(isBehaviourSubject("feat: x")).toBe(true);
    expect(isBehaviourSubject("refactor(mcp): one path")).toBe(false);
    expect(isBehaviourSubject("docs: x")).toBe(false);
    expect(isBehaviourSubject("Merge p7-w2")).toBe(false);
  });

  it("parses --range and repeated --allow <sha>=<reason>", () => {
    const a = parseArgs(["--range", "a..b", "--allow", "abc1234=scaffold for a new package", "--allow", "def5678: rename only"]);
    expect(a.range).toBe("a..b");
    expect(a.allow.get("abc1234")).toBe("scaffold for a new package");
    expect(a.allow.get("def5678")).toBe("rename only");
    expect(() => parseArgs(["--range", "a..b", "--allow", "abc1234"])).toThrow(/reason/);
    expect(() => parseArgs([])).toThrow(/--range/);
  });
});

describe("checkRange on a throwaway repo", () => {
  const A = "packages/foo/src";
  function history() {
    const r = mkRepo();
    const base = r.commit("chore: base", {
      [`${A}/add.ts`]: "export const add = 'plus';\n",
      [`${A}/add.test.ts`]: `expect ${A}/add.ts has plus\n`,
    });
    const red1 = r.commit("test(foo): mul (failing)", { [`${A}/mul.test.ts`]: `expect ${A}/mul.ts has times\n` });
    r.commit("docs: notes", { "docs/notes.md": "x\n" });
    const green1 = r.commit("feat(foo): mul", { [`${A}/mul.ts`]: "export const mul = 'times';\n" });
    // A red that also ships the product code, so it cannot fail.
    const red2 = r.commit("test(foo): sub (failing)", {
      [`${A}/sub.test.ts`]: `expect ${A}/sub.ts has minus\n`,
      [`${A}/sub.ts`]: "export const sub = 'minus';\n",
    });
    // Its green edits the red's test.
    const green2 = r.commit("feat(foo): sub", {
      [`${A}/sub.ts`]: "export const sub = 'minus!';\n",
      [`${A}/sub.test.ts`]: `expect ${A}/sub.ts has minus!\n`,
    });
    // A behaviour change with no red, which also breaks add.test.ts.
    const shipped = r.commit("fix(foo): add says sum", { [`${A}/add.ts`]: "export const add = 'sum';\n" });
    r.commit("chore: unrelated", { "README.md": "x\n" });
    // A "test" commit that only repairs the stale expectation: passes at once, failed at its parent.
    const repair = r.commit("test(foo): add expectation is sum", { [`${A}/add.test.ts`]: `expect ${A}/add.ts has sum\n` });
    // A behaviour change with no red that does not break anything.
    const lone = r.commit("perf(foo): faster mul", { [`${A}/mul.ts`]: "export const mul = 'times'; // fast\n" });
    // A red whose green never fixes it.
    const red3 = r.commit("test(foo): div (red)", { [`${A}/div.test.ts`]: `expect ${A}/div.ts has divide\n` });
    const green3 = r.commit("feat(foo): div (green)", { [`${A}/div.ts`]: "export const div = 'over';\n" });
    return { ...r, base, red1, green1, red2, green2, shipped, repair, lone, red3, green3 };
  }

  it("pairs reds with greens and reports each deviation kind", async () => {
    const h = history();
    const runner = fakeRunner(h.dir);
    const res = await checkRange({ repo: h.dir, range: `${h.base}..HEAD`, runner, allow: new Map() });
    const pairs = res.pairs.map((p) => [p.red.slice(0, 7), p.green?.slice(0, 7)]);
    expect(pairs).toContainEqual([h.red1.slice(0, 7), h.green1.slice(0, 7)]);
    expect(pairs).toContainEqual([h.red2.slice(0, 7), h.green2.slice(0, 7)]);
    expect(pairs).toContainEqual([h.red3.slice(0, 7), h.green3.slice(0, 7)]);

    const kinds = (sha: string) => res.violations.filter((v) => v.sha === sha).map((v) => v.kind).sort();
    expect(kinds(h.red1)).toEqual([]);
    expect(kinds(h.green1)).toEqual([]);
    expect(kinds(h.red2)).toEqual(["red-passes", "red-touches-product"]);
    // A red that never failed covers nothing, so its green has no red either.
    expect(kinds(h.green2)).toEqual(["green-edits-red-test", "no-red"]);
    expect(kinds(h.shipped)).toEqual(["no-red", "shipped-failing-test"]);
    expect(kinds(h.repair)).toEqual(["red-passes"]);
    expect(kinds(h.lone)).toEqual(["no-red"]);
    expect(kinds(h.green3)).toEqual(["green-fails"]);
    expect(res.violations.find((v) => v.sha === h.repair)!.detail).toContain(h.shipped.slice(0, 7));
    expect(res.exitCode).toBe(1);
  });

  it("an --allow entry keeps the row, prints the reason and no longer fails the run", async () => {
    const r = mkRepo();
    const base = r.commit("chore: base", { "packages/foo/src/a.ts": "a\n" });
    const lone = r.commit("fix(foo): tweak", { "packages/foo/src/a.ts": "b\n" });
    const res = await checkRange({
      repo: r.dir,
      range: `${base}..HEAD`,
      runner: fakeRunner(r.dir),
      allow: new Map([[lone.slice(0, 7), "rename only, covered by typecheck"]]),
    });
    expect(res.violations).toHaveLength(1);
    expect(res.violations[0]!.allowed).toBe("rename only, covered by typecheck");
    expect(res.exitCode).toBe(0);
    const md = renderReport(res);
    expect(md).toContain("rename only, covered by typecheck");
    expect(md).toContain(lone.slice(0, 7));
  });

  it("a clean history passes", async () => {
    const r = mkRepo();
    const base = r.commit("chore: base", { "packages/foo/src/a.ts": "a\n" });
    r.commit("test(foo): b (failing)", { "packages/foo/src/b.test.ts": "expect packages/foo/src/b.ts has bee\n" });
    r.commit("feat(foo): b", { "packages/foo/src/b.ts": "bee\n" });
    r.commit("refactor(foo): tidy", { "packages/foo/src/a.ts": "aa\n" });
    const res = await checkRange({ repo: r.dir, range: `${base}..HEAD`, runner: fakeRunner(r.dir), allow: new Map() });
    expect(res.violations).toEqual([]);
    expect(res.exitCode).toBe(0);
    expect(renderReport(res)).toMatch(/no deviations/i);
  });

  it("pairs a red on a branch with the green on that branch, not a later commit on main", async () => {
    const r = mkRepo();
    const base = r.commit("chore: base", { "packages/foo/src/a.ts": "a\n" });
    git(r.dir, "checkout", "-q", "-b", "side");
    const red = r.commit("test(foo): b (failing)", { "packages/foo/src/b.test.ts": "expect packages/foo/src/b.ts has bee\n" });
    const green = r.commit("feat(foo): b", { "packages/foo/src/b.ts": "bee\n" });
    git(r.dir, "checkout", "-q", "main");
    r.commit("refactor(foo): main-only", { "packages/foo/src/a.ts": "aa\n" });
    git(r.dir, "merge", "-q", "--no-ff", "-m", "Merge side", "side");
    const res = await checkRange({ repo: r.dir, range: `${base}..HEAD`, runner: fakeRunner(r.dir), allow: new Map() });
    expect(res.pairs.map((p) => [p.red, p.green])).toEqual([[red, green]]);
    expect(res.violations).toEqual([]);
  });
});

describe("checkRange traces a cross-package break to the merge that shipped it", () => {
  it("finds tests in other packages that import the changed package and name the module", async () => {
    const r = mkRepo();
    const base = r.commit("chore: base", {
      "packages/foo/src/planner.ts": "read\n",
      "packages/bar/src/verbs.ts": "read\n",
    });
    // Branch one changes the verbs; branch two adds a drift test in another package.
    git(r.dir, "checkout", "-q", "-b", "actions");
    r.commit("refactor(bar): act verb", { "packages/bar/src/verbs.ts": "read act\n" });
    git(r.dir, "checkout", "-q", "main");
    git(r.dir, "checkout", "-q", "-b", "router", base);
    r.commit("chore(bar): planner drift check", {
      "packages/bar/src/plan.test.ts":
        "// import { table } from '@hypercrawl/foo' (the planner)\nexpect-same packages/foo/src/planner.ts packages/bar/src/verbs.ts\n",
    });
    git(r.dir, "checkout", "-q", "main");
    git(r.dir, "merge", "-q", "--no-ff", "-m", "Merge actions", "actions");
    git(r.dir, "merge", "-q", "--no-ff", "-m", "Merge router", "router");
    const mergeRouter = git(r.dir, "rev-parse", "HEAD");
    const fix = r.commit("fix(foo): planner knows act", { "packages/foo/src/planner.ts": "read act\n" });
    const res = await checkRange({ repo: r.dir, range: `${base}..HEAD`, runner: fakeRunner(r.dir), allow: new Map() });
    const shipped = res.violations.find((v) => v.kind === "shipped-failing-test");
    expect(shipped?.sha).toBe(mergeRouter);
    expect(shipped?.detail).toContain("packages/bar/src/plan.test.ts");
    const noRed = res.violations.find((v) => v.sha === fix && v.kind === "no-red");
    expect(noRed?.detail).toContain(`failing since ${mergeRouter.slice(0, 7)}`);
  });
});

describe("checkRange does not call a red's own failing test shipped", () => {
  it("a red whose test is fixed from another package is not a shipped failure", async () => {
    const r = mkRepo();
    const base = r.commit("chore: base", { "packages/bar/src/config.ts": "default core\n" });
    const red = r.commit("test(foo): default matches the runtime (failing)", {
      "packages/foo/src/toolsets.test.ts": "// from '@hypercrawl/bar' config\nexpect packages/bar/src/config.ts has default verbs\n",
    });
    const fix = r.commit("fix(bar): config default is verbs", { "packages/bar/src/config.ts": "default verbs\n" });
    const res = await checkRange({ repo: r.dir, range: `${base}..HEAD`, runner: fakeRunner(r.dir), allow: new Map() });
    expect(res.violations.filter((v) => v.sha === red).map((v) => v.kind)).toEqual(["red-without-green"]);
    expect(res.violations.some((v) => v.kind === "shipped-failing-test")).toBe(false);
    expect(res.violations.find((v) => v.sha === fix && v.kind === "no-red")?.detail).toContain(`red ${red.slice(0, 7)}`);
  });
});

describe("WorktreeRunner", () => {
  it("runs vitest in a temporary worktree and never touches the caller's tree", async () => {
    const nodeModules = join(REPO_ROOT, "node_modules");
    if (!existsSync(join(nodeModules, "vitest"))) throw new Error("vitest is not installed at the repo root");
    const r = mkRepo();
    r.commit("chore: base", { "package.json": '{"type":"module"}\n', "packages/foo/src/a.ts": "export const a = 1;\n" });
    const testBody = "import { expect, it } from 'vitest';\nimport { a } from './a.js';\nit('a is 2', () => expect(a).toBe(2));\n";
    const red = r.commit("test(foo): a is 2 (failing)", { "packages/foo/src/a.test.ts": testBody });
    const green = r.commit("feat(foo): a is 2", { "packages/foo/src/a.ts": "export const a = 2;\n" });
    // Leave the caller's tree dirty and on an older commit to prove it is not touched.
    git(r.dir, "checkout", "-q", red);
    writeFileSync(join(r.dir, "scratch.txt"), "mine\n");
    const statusBefore = git(r.dir, "status", "--porcelain");

    const runner = new WorktreeRunner({ repo: r.dir, nodeModules, jobs: 1, timeoutMs: 120_000 });
    try {
      const atRed = await runner.run(red, ["packages/foo/src/a.test.ts"]);
      const atGreen = await runner.run(green, ["packages/foo/src/a.test.ts", "packages/foo/src/gone.test.ts"]);
      expect(atRed).toEqual({ "packages/foo/src/a.test.ts": "fail" });
      expect(atGreen).toEqual({ "packages/foo/src/a.test.ts": "pass", "packages/foo/src/gone.test.ts": "missing" });
    } finally {
      await runner.close();
    }
    expect(git(r.dir, "rev-parse", "HEAD")).toBe(red);
    expect(git(r.dir, "status", "--porcelain")).toBe(statusBefore);
    expect(git(r.dir, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  }, 180_000);

  it("does not count a known machine-only failure as a failing file", async () => {
    const nodeModules = join(REPO_ROOT, "node_modules");
    const r = mkRepo();
    const body =
      "import { expect, it, describe } from 'vitest';\n" +
      "describe('browser', () => { it('needs a real browser', () => expect(1).toBe(2)); });\n" +
      "it('works', () => expect(1).toBe(1));\n";
    const sha = r.commit("chore: base", { "package.json": '{"type":"module"}\n', "packages/foo/src/b.test.ts": body });
    const known = [{ file: "packages/foo/src/b.test.ts", name: "browser > needs a real browser", reason: "machine-only", added: "2026-12-14" }];
    const withKnown = new WorktreeRunner({ repo: r.dir, nodeModules, jobs: 1, timeoutMs: 120_000, known });
    const without = new WorktreeRunner({ repo: r.dir, nodeModules, jobs: 1, timeoutMs: 120_000 });
    try {
      expect(await withKnown.run(sha, ["packages/foo/src/b.test.ts"])).toEqual({ "packages/foo/src/b.test.ts": "pass" });
      expect(await without.run(sha, ["packages/foo/src/b.test.ts"])).toEqual({ "packages/foo/src/b.test.ts": "fail" });
    } finally {
      await withKnown.close();
      await without.close();
    }
  }, 180_000);

  it("parses --known", () => {
    expect(parseArgs(["--range", "a..b", "--known", "k.json"]).known).toBe("k.json");
    expect(parseArgs(["--range", "a..b"]).known).toBe("bench/known-failures.json");
  });
});
