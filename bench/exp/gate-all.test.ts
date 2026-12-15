import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  classify,
  failuresFromVitest,
  type Exec,
  type KnownFailure,
  matchKnown,
  runGateAll,
  validateKnown,
} from "./gate-all.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CWD = "/repo";

type Assertion = { title: string; ancestorTitles: string[]; status: "passed" | "failed" | "skipped" };
function vjson(files: Record<string, Assertion[] | "load-error">) {
  return {
    success: !Object.values(files).some((a) => a === "load-error" || a.some((t) => t.status === "failed")),
    testResults: Object.entries(files).map(([f, a]) =>
      a === "load-error"
        ? { name: `${CWD}/${f}`, status: "failed", message: "Cannot find module", assertionResults: [] }
        : {
            name: `${CWD}/${f}`,
            status: a.some((t) => t.status === "failed") ? "failed" : "passed",
            assertionResults: a,
          },
    ),
  };
}
const ok = (title: string, ...anc: string[]): Assertion => ({ title, ancestorTitles: anc, status: "passed" });
const bad = (title: string, ...anc: string[]): Assertion => ({ title, ancestorTitles: anc, status: "failed" });

const KNOWN: KnownFailure[] = [
  { file: "packages/core/src/browser.test.ts", name: "fetchRenderedHtml > returns the rendered HTML", reason: "no Chromium here", added: "2026-12-14" },
  { file: "packages/mcp-server/src/deps.test.ts", name: "*", reason: "timing", added: "2026-12-14", flaky: true },
];

/** A fake exec: fixed exit codes per step, and a vitest JSON written to --outputFile. */
function fakeExec(codes: { typecheck?: number; bench?: number; vitest?: number }, json: unknown | null): Exec & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (cmd: string, args: string[]) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    if (line.includes("typecheck")) return { code: codes.typecheck ?? 0, ms: 5, output: "tsc output" };
    if (line.startsWith("npm run bench")) return { code: codes.bench ?? 0, ms: 5, output: "bench output" };
    const out = args.find((a) => a.startsWith("--outputFile="))!.slice("--outputFile=".length);
    if (json !== null) writeFileSync(out, JSON.stringify(json));
    return { code: codes.vitest ?? 0, ms: 5, output: "vitest output" };
  }) as unknown as Exec & { calls: string[] };
  fn.calls = calls;
  return fn;
}

describe("failure parsing and matching", () => {
  it("names a failure by file and its describe path, and a load error by the file", () => {
    const f = failuresFromVitest(
      vjson({
        "packages/a/src/x.test.ts": [ok("works"), bad("breaks", "outer", "inner")],
        "packages/a/src/y.test.ts": "load-error",
      }),
      CWD,
    );
    expect(f.failures).toEqual([
      { file: "packages/a/src/x.test.ts", name: "outer > inner > breaks" },
      { file: "packages/a/src/y.test.ts", name: "(file failed to load)" },
    ]);
    expect(f.passed).toBe(1);
    expect(f.failed).toBe(2);
  });

  it("matches known entries by file and name, with * as a wildcard", () => {
    const k = (name: string): KnownFailure => ({ file: "a.test.ts", name, reason: "r", added: "2026-12-14" });
    expect(matchKnown({ file: "a.test.ts", name: "x > y" }, k("x > y"))).toBe(true);
    expect(matchKnown({ file: "a.test.ts", name: "x > y" }, k("x > z"))).toBe(false);
    expect(matchKnown({ file: "b.test.ts", name: "x > y" }, k("*"))).toBe(false);
    expect(matchKnown({ file: "a.test.ts", name: "x > popups and workers" }, k("*popups*"))).toBe(true);
    expect(matchKnown({ file: "a.test.ts", name: "(file failed to load)" }, k("*"))).toBe(true);
  });

  it("splits failures into unexpected, known and flaky, and lists stale entries", () => {
    const c = classify(
      [
        { file: "packages/core/src/browser.test.ts", name: "fetchRenderedHtml > returns the rendered HTML" },
        { file: "packages/mcp-server/src/deps.test.ts", name: "buildServerDeps > spaces" },
        { file: "packages/x/src/new.test.ts", name: "brand new failure" },
      ],
      [...KNOWN, { file: "packages/gone.test.ts", name: "fixed", reason: "r", added: "2026-12-14" }],
    );
    expect(c.unexpected).toEqual([{ file: "packages/x/src/new.test.ts", name: "brand new failure" }]);
    expect(c.known.map((x) => x.failure.file)).toEqual(["packages/core/src/browser.test.ts"]);
    expect(c.flaky.map((x) => x.failure.file)).toEqual(["packages/mcp-server/src/deps.test.ts"]);
    expect(c.stale.map((k) => k.file)).toEqual(["packages/gone.test.ts"]);
  });

  it("refuses a known-failures entry without file, name, reason or date", () => {
    expect(() => validateKnown([{ file: "a", name: "b", reason: "", added: "2026-12-14" }])).toThrow(/reason/);
    expect(() => validateKnown([{ file: "a", name: "b", reason: "r", added: "Dec 14" }])).toThrow(/added/);
    expect(() => validateKnown({})).toThrow(/array/);
  });

  it("refuses a whole-file \"*\" entry unless its reason says why the file cannot be narrowed", () => {
    const k = (reason: string) => [{ file: "a.test.ts", name: "*", reason, added: "2026-12-14", flaky: true }];
    expect(() => validateKnown(k("flaky: times out under load"))).toThrow(/whole file/);
    expect(validateKnown(k("whole file: every test shares one browser launch that times out under load"))).toHaveLength(1);
    // Patterns that name part of a file stay allowed.
    expect(validateKnown([{ file: "a.test.ts", name: "*popups*", reason: "flaky", added: "2026-12-14" }])).toHaveLength(1);
  });

  it("the committed bench/known-failures.json is valid and lists the machine-only and flaky tests", () => {
    const list = validateKnown(JSON.parse(readFileSync(resolve(REPO_ROOT, "bench/known-failures.json"), "utf8")));
    const fixed = list.filter((k) => !k.flaky);
    const flaky = list.filter((k) => k.flaky);
    expect(fixed.filter((k) => k.file === "packages/core/src/browser.test.ts")).toHaveLength(2);
    expect(fixed.some((k) => k.file === "packages/cli/src/connect-page-browser.test.ts")).toBe(true);
    expect(fixed).toHaveLength(3);
    for (const f of ["egress-gaps.test.ts", "deps.test.ts"])
      expect(flaky.some((k) => k.file.endsWith(f)), f).toBe(true);
  });

  it("the committed list names the flaky tests, not whole files (Phase 8 rules audit)", () => {
    const list = validateKnown(JSON.parse(readFileSync(resolve(REPO_ROOT, "bench/known-failures.json"), "utf8")));
    // A bare "*" hides every failure in the file, including a red test that should fail.
    for (const k of list) expect(k.name, `${k.file} must not be a whole-file wildcard`).not.toBe("*");
    // guided-login-viewer.test.ts never flaked when its Chromium was present (5 runs alone, 44 under
    // load, every Phase 8 gate-all log); its logged failures were a missing browser, not timing.
    expect(list.some((k) => k.file.endsWith("guided-login-viewer.test.ts"))).toBe(false);
    const deps = list.filter((k) => k.file === "packages/mcp-server/src/deps.test.ts");
    expect(deps.map((k) => k.name)).toEqual(["buildServerDeps > keeps a session-aware renderer inside the recovery pipeline"]);
    expect(deps[0]!.flaky).toBe(true);
    // Every exact name is a real test: its last segment appears as a title in the file.
    for (const k of list.filter((x) => !x.name.includes("*"))) {
      const title = k.name.split(" > ").at(-1)!;
      expect(readFileSync(resolve(REPO_ROOT, k.file), "utf8"), `${k.file}: ${k.name}`).toContain(title);
    }
  });
});

describe("runGateAll", () => {
  const green = vjson({ "packages/a/src/x.test.ts": [ok("works")] });

  it("passes when every step exits 0 and no test fails", async () => {
    const exec = fakeExec({}, green);
    const r = await runGateAll({ cwd: CWD, exec, known: KNOWN });
    expect(r.exitCode).toBe(0);
    expect(exec.calls.map((c) => c.split(" --outputFile")[0])).toEqual([
      "npm run typecheck",
      "npm run bench -- --gate",
      "npx vitest run packages bench --reporter=json",
    ]);
    expect(r.summary).toMatch(/gate-all: PASS/);
    expect(r.summary.split("\n").length).toBeLessThanOrEqual(40);
  });

  it("fails on a non-zero typecheck or bench gate", async () => {
    const r1 = await runGateAll({ cwd: CWD, exec: fakeExec({ typecheck: 2 }, green), known: KNOWN });
    expect(r1.exitCode).toBe(1);
    expect(r1.summary).toMatch(/typecheck\s+FAIL/);
    const r2 = await runGateAll({ cwd: CWD, exec: fakeExec({ bench: 1 }, green), known: KNOWN });
    expect(r2.exitCode).toBe(1);
    expect(r2.summary).toMatch(/bench --gate\s+FAIL/);
  });

  it("passes with only known and flaky failures, and reports both", async () => {
    const json = vjson({
      "packages/core/src/browser.test.ts": [bad("returns the rendered HTML", "fetchRenderedHtml")],
      "packages/mcp-server/src/deps.test.ts": [bad("spaces", "buildServerDeps")],
      "packages/a/src/x.test.ts": [ok("works")],
    });
    const r = await runGateAll({ cwd: CWD, exec: fakeExec({ vitest: 1 }, json), known: KNOWN });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain("known");
    expect(r.summary).toContain("flaky");
    expect(r.summary).toContain("deps.test.ts");
  });

  it("fails on a failure that is not in the known list, and names it", async () => {
    const json = vjson({ "packages/a/src/x.test.ts": [bad("brand new", "suite")] });
    const r = await runGateAll({ cwd: CWD, exec: fakeExec({ vitest: 1 }, json), known: KNOWN });
    expect(r.exitCode).toBe(1);
    expect(r.summary).toContain("packages/a/src/x.test.ts > suite > brand new");
  });

  it("fails when vitest exits non-zero with no failing test, or writes no report", async () => {
    const r1 = await runGateAll({ cwd: CWD, exec: fakeExec({ vitest: 1 }, green), known: KNOWN });
    expect(r1.exitCode).toBe(1);
    expect(r1.summary).toMatch(/exited 1 with no failing test/);
    const r2 = await runGateAll({ cwd: CWD, exec: fakeExec({}, null), known: KNOWN });
    expect(r2.exitCode).toBe(1);
    expect(r2.summary).toMatch(/no JSON report/);
  });

  it("reports a known non-flaky entry that now passes as stale without failing", async () => {
    const r = await runGateAll({ cwd: CWD, exec: fakeExec({}, green), known: KNOWN });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toMatch(/stale/);
    expect(r.summary).toContain("browser.test.ts");
  });
});
