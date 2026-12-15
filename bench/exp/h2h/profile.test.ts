import { describe, expect, it } from "vitest";
import { openPhases, parseDebugLine, parseProfileArgs, summarizeArms, type ProfileRow } from "./profile.js";

const T = (ms: number) => new Date(Date.UTC(2026, 11, 14, 19, 0, 0) + ms).toISOString();
const line = (ms: number, text: string) => `${T(ms)} pw:api ${text}`;

describe("parseDebugLine", () => {
  it("reads the timestamp and message of a Playwright debug line", () => {
    const l = parseDebugLine(line(5, "=> browserType.launch started"));
    expect(l).toEqual({ at: Date.UTC(2026, 11, 14, 19, 0, 0) + 5, text: "pw:api => browserType.launch started" });
  });
  it("ignores lines without a leading ISO timestamp", () => {
    expect(parseDebugLine("hypercrawl-mcp 0.2.0 ready (stdio).")).toBeNull();
    expect(parseDebugLine("")).toBeNull();
  });
});

describe("openPhases", () => {
  const start = Date.UTC(2026, 11, 14, 19, 0, 0);
  const raw = [
    line(200, "=> browserType.launch started"),
    line(340, "<= browserType.launch succeeded"),
    line(346, "=> browser.newContext started"),
    line(353, "=> browserContext.newPage started"),
    line(453, "<= browserContext.newPage succeeded"),
    line(458, "=> page.goto started"),
    line(468, "<= page.goto succeeded"),
    line(3546, "=> page.content started"),
  ];
  const lines = raw.map((r) => parseDebugLine(r)!);

  it("splits the open call into launch, context, page, navigation and the wait after it", () => {
    expect(openPhases(lines, start, start + 3550)).toEqual({
      preLaunchMs: 200, launchMs: 140, contextMs: 13, pageMs: 105, navigationMs: 10, afterNavigationMs: 3082, browserReused: false,
    });
  });

  it("has no launch phase when the pooled browser was reused", () => {
    const reused = lines.filter((l) => !l.text.includes("browserType.launch"));
    const p = openPhases(reused, start, start + 3550)!;
    expect(p.browserReused).toBe(true);
    expect(p.launchMs).toBe(0);
    expect(p.preLaunchMs).toBe(346);
  });

  it("only reads lines inside the call window", () => {
    const earlier = [parseDebugLine(line(-500, "=> page.goto started"))!, ...lines];
    expect(openPhases(earlier, start, start + 3550)!.navigationMs).toBe(10);
  });

  it("returns null when the call never navigated", () => {
    expect(openPhases(lines.slice(0, 3), start, start + 400)).toBeNull();
  });
});

describe("parseProfileArgs", () => {
  it("takes named arms with their own checkout and database", () => {
    const a = parseProfileArgs(["--arm", "base=/w/base@postgresql://h/b", "--arm", "head=/w/head@postgresql://h/h", "--repeats", "3", "--out", "/tmp/o"]);
    expect(a.arms).toEqual([
      { name: "base", root: "/w/base", db: "postgresql://h/b" },
      { name: "head", root: "/w/head", db: "postgresql://h/h" },
    ]);
    expect(a.repeats).toBe(3);
    expect(a.humanize).toEqual(["auto"]);
    expect(a.phases).toBe(true);
  });
  it("needs at least one arm and an out dir", () => {
    expect(() => parseProfileArgs(["--out", "/tmp/o"])).toThrow(/--arm/);
    expect(() => parseProfileArgs(["--arm", "a=/w@postgresql://h/a"])).toThrow(/--out/);
  });
});

describe("summarizeArms", () => {
  const row = (arm: string, taskId: string, repeat: number, latencyMs: number, success = true): ProfileRow => ({
    arm, humanize: "auto", taskId, repeat, order: 0, success, latencyMs, calls: [], open: null,
  });

  it("pairs rows by task and repeat and reports the median speedup of the second arm", () => {
    const rows: ProfileRow[] = [];
    for (let r = 0; r < 3; r++) {
      for (const [i, t] of ["a", "b", "c", "d"].entries()) {
        rows.push(row("base", t, r, 4000 + i * 10));
        rows.push(row("head", t, r, 1000 + i * 10));
      }
    }
    const s = summarizeArms(rows, { base: "base", branch: "head", humanize: "auto", resamples: 500 });
    expect(s.pairs).toBe(12);
    expect(s.success).toEqual({ base: 4, branch: 4, tasks: 4 });
    expect(s.speedup.point).toBeCloseTo(1 - 1015 / 4015, 3);
    expect(s.speedup.lo).toBeGreaterThan(0.7);
    expect(s.perTask.map((p) => p.taskId)).toEqual(["a", "b", "c", "d"]);
    expect(s.perTask[0]).toMatchObject({ base: 4000, branch: 1000 });
  });

  it("counts a task as succeeded only when every repeat succeeded", () => {
    const rows = [row("base", "a", 0, 10), row("base", "a", 1, 10, false), row("head", "a", 0, 5), row("head", "a", 1, 5)];
    expect(summarizeArms(rows, { base: "base", branch: "head", humanize: "auto", resamples: 50 }).success).toEqual({ base: 0, branch: 1, tasks: 1 });
  });
});
