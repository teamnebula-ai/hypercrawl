import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { defaultSteps, parseArgs, runGateMerge, type MergeStep } from "./gate-merge.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const step = (name: string, exitCode: number, report = `${name} report\n`): MergeStep & { ran: boolean } => {
  const s = {
    name,
    ran: false,
    run: async () => {
      s.ran = true;
      return { exitCode, report };
    },
  };
  return s;
};

describe("gate-merge", () => {
  it("passes when every step passes and prints each step's report", async () => {
    const steps = [step("scan-diff", 0), step("check-red-first", 0), step("gate-all", 0)];
    const r = await runGateMerge("a..b", steps);
    expect(r.exitCode).toBe(0);
    expect(r.report).toContain("scan-diff report");
    expect(r.report).toContain("gate-all report");
    expect(r.report).toMatch(/gate:merge a\.\.b: PASS/);
  });

  it("fails when any step fails, still runs the rest, and names the failing step", async () => {
    const steps = [step("scan-diff", 0), step("check-red-first", 1), step("gate-all", 0)];
    const r = await runGateMerge("a..b", steps);
    expect(r.exitCode).toBe(1);
    expect(steps.every((s) => s.ran)).toBe(true);
    expect(r.report).toMatch(/gate:merge a\.\.b: FAIL/);
    expect(r.report).toMatch(/check-red-first\s+FAIL/);
  });

  it("a step that throws is a failure with its message", async () => {
    const boom: MergeStep = {
      name: "scan-diff",
      run: async () => {
        throw new Error("bad revision 'x..y'");
      },
    };
    const r = await runGateMerge("x..y", [boom, step("gate-all", 0)]);
    expect(r.exitCode).toBe(1);
    expect(r.report).toContain("bad revision");
  });

  it("parses --range, passes --allow through and can skip gate-all", () => {
    const a = parseArgs(["--range", "a..b", "--allow", "abc1234=reason one", "--jobs", "2", "--skip-gate-all"]);
    expect(a).toMatchObject({ range: "a..b", allow: ["abc1234=reason one"], jobs: 2, skipGateAll: true });
    expect(() => parseArgs([])).toThrow(/--range/);
    expect(defaultSteps(a, REPO_ROOT).map((s) => s.name)).toEqual(["scan-diff", "check-red-first"]);
    expect(defaultSteps({ ...a, skipGateAll: false }, REPO_ROOT).map((s) => s.name)).toEqual([
      "scan-diff",
      "check-red-first",
      "gate-all",
    ]);
  });

  it("is wired as npm run gate:merge, next to gate:all", () => {
    const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts["gate:merge"]).toBe("tsx bench/exp/gate-merge.ts");
    expect(pkg.scripts["gate:all"]).toBe("tsx bench/exp/gate-all.ts");
  });
});
