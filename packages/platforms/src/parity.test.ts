import { describe, it, expect } from "vitest";
import { compareParity, aggregateParity, DEFAULT_PARITY_THRESHOLDS } from "./parity.js";
import type { PlatformResult, PlatformRecord } from "./types.js";

function result(records: PlatformRecord[]): PlatformResult {
  return { kind: "posts", records, costUsd: 0, engine: "native" };
}
function rec(id: string, fields: Record<string, unknown>): PlatformRecord {
  return { id, fields };
}

describe("compareParity", () => {
  it("passes on identical native + bridge results", () => {
    const recs = [rec("1", { desc: "a", plays: 10 }), rec("2", { desc: "b", plays: 20 })];
    const r = compareParity("tiktok", result(recs), result(recs), ["desc", "plays"]);
    expect(r.verdict).toBe("pass");
    expect(r.recall).toBe(1);
    expect(r.precision).toBe(1);
    expect(r.fieldAgreement).toBe(1);
    expect(r.reasons).toEqual([]);
  });

  it("fails on low recall (native missing records the bridge returned)", () => {
    const bridge = result([rec("1", { desc: "a" }), rec("2", { desc: "b" }), rec("3", { desc: "c" }), rec("4", { desc: "d" }), rec("5", { desc: "e" })]);
    const native = result([rec("1", { desc: "a" })]); // only 1 of 5 -> recall 0.2
    const r = compareParity("tiktok", native, bridge, ["desc"]);
    expect(r.recall).toBeCloseTo(0.2);
    expect(r.verdict).toBe("fail");
    expect(r.reasons[0]).toContain("recall");
  });

  it("fails on low field agreement (native maps a field wrong)", () => {
    const bridge = result([rec("1", { plays: 100 }), rec("2", { plays: 200 })]);
    const native = result([rec("1", { plays: 999 }), rec("2", { plays: 888 })]); // both disagree
    const r = compareParity("tiktok", native, bridge, ["plays"]);
    expect(r.recall).toBe(1);
    expect(r.fieldAgreement).toBe(0);
    expect(r.verdict).toBe("fail");
    expect(r.mismatches).toHaveLength(2);
    expect(r.reasons[0]).toContain("fieldAgreement");
  });

  it("treats an empty bridge as recall=1 (nothing to reproduce)", () => {
    const r = compareParity("tiktok", result([rec("1", { desc: "a" })]), result([]), ["desc"]);
    expect(r.recall).toBe(1);
    expect(r.verdict).toBe("pass");
  });

  it("compares objects structurally (JSON-normalized)", () => {
    const bridge = result([rec("1", { stats: { plays: 10 } })]);
    const nativeMatch = result([rec("1", { stats: { plays: 10 } })]);
    const nativeDiff = result([rec("1", { stats: { plays: 11 } })]);
    expect(compareParity("t", nativeMatch, bridge, ["stats"]).fieldAgreement).toBe(1);
    expect(compareParity("t", nativeDiff, bridge, ["stats"]).fieldAgreement).toBe(0);
  });

  it("honors custom thresholds", () => {
    const bridge = result([rec("1", {}), rec("2", {}), rec("3", {}), rec("4", {}), rec("5", {})]);
    const native = result([rec("1", {}), rec("2", {}), rec("3", {})]); // recall 0.6
    expect(compareParity("t", native, bridge, []).verdict).toBe("fail"); // 0.6 < 0.8 default
    expect(compareParity("t", native, bridge, [], { minRecall: 0.5 }).verdict).toBe("pass");
  });

  it("uses the default thresholds when none supplied", () => {
    const recs = [rec("1", { a: 1 })];
    const r = compareParity("t", result(recs), result(recs), ["a"]);
    expect(r.thresholds).toEqual(DEFAULT_PARITY_THRESHOLDS);
  });
});

describe("aggregateParity", () => {
  it("passes the gate only when every run passed", () => {
    const recs = [rec("1", { a: 1 })];
    const pass = compareParity("tiktok", result(recs), result(recs), ["a"]);
    const fail = compareParity("tiktok", result([]), result(recs), ["a"]);
    expect(aggregateParity([pass, pass]).verdict).toBe("pass");
    expect(aggregateParity([pass, fail]).verdict).toBe("fail");
    expect(aggregateParity([pass, fail]).passed).toBe(1);
    expect(aggregateParity([]).verdict).toBe("fail");
  });
});
