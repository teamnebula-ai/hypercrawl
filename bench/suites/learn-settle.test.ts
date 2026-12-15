/**
 * The learn-settle bench suite meets the Phase 4 R3 exit targets on its simulated page
 * timelines, and the legacy fixed wait (networkidle + 2.5 s) it replaces is measured beside it.
 */
import { describe, expect, it } from "vitest";
import { loadLearnSettleFixtures, runLearnSettleSuite } from "./learn-settle.js";

describe("learn-settle suite", () => {
  it("has SPA and non-SPA fixtures", () => {
    const f = loadLearnSettleFixtures();
    expect(f.filter((c) => c.kind === "spa").length).toBeGreaterThanOrEqual(10);
    expect(f.filter((c) => c.kind === "static").length).toBeGreaterThanOrEqual(8);
  });

  it("learns late endpoints in >= 90% of SPA fixtures and adds <= 1.5 s p95 on non-SPA pages", async () => {
    const r = await runLearnSettleSuite();
    const m = r.metrics as Record<string, number>;
    expect(m.errors).toBe(0);
    expect(m.spaLearnedRate).toBeGreaterThanOrEqual(0.9);
    expect(m["staticAddedWait.p95Ms"]).toBeLessThanOrEqual(1_500);
    expect(m.targetsMet).toBe(1);
    // Every SPA wait is bounded by the cap.
    expect(m["spaWait.maxMs"]).toBeLessThanOrEqual(6_200);
    // The adaptive settle beats the legacy fixed wait on both axes.
    expect(m.spaLearnedRate).toBeGreaterThan(m["legacy.spaLearnedRate"]!);
    expect(m["staticAddedWait.p95Ms"]).toBeLessThan(m["legacy.staticAddedWait.p95Ms"]!);
  });
});
