import { describe, expect, it } from "vitest";
import { SearchFailure, SearchMeasurement, elapsedMilliseconds } from "./search-measurement.js";

describe("SearchMeasurement", () => {
  it("rounds elapsed time and snapshots independent copies", () => {
    let now = 100;
    const measurement = new SearchMeasurement(() => now);
    now = 112.3456;
    measurement.measureSync("filter", () => undefined);
    now = 120.9986;
    measurement.attempt("searxng", "results", 112.3456, 4, 3);
    now = 120.999;

    const first = measurement.snapshot();
    expect(first.timings.totalMs).toBe(20.999);
    expect(first.timings.filterMs).toBe(0);
    expect(first.providerAttempts).toEqual([
      { provider: "searxng", outcome: "results", durationMs: 8.653, rawCount: 4, acceptedCount: 3 },
    ]);
    first.providerAttempts[0]!.provider = "changed";
    expect(measurement.snapshot().providerAttempts[0]!.provider).toBe("searxng");
  });

  it("records an attempted stage when the operation throws", async () => {
    let now = 0;
    const measurement = new SearchMeasurement(() => now);
    await expect(measurement.measure("provider", async () => {
      now = 4;
      throw new Error("offline");
    })).rejects.toThrow("offline");
    expect(measurement.snapshot().timings.providerMs).toBe(4);
  });

  it("keeps SearchFailure diagnostics safe and typed", () => {
    const diagnostics = new SearchMeasurement(() => 0).snapshot();
    const failure = new SearchFailure("provider ladder exhausted", diagnostics);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.name).toBe("SearchFailure");
    expect(JSON.stringify(failure.diagnostics)).not.toContain("tenant");
    expect(elapsedMilliseconds(10, 9)).toBe(0);
  });
});
