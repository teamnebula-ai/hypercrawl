/**
 * @hypercrawl/mcp-server — acquire-tool.test.ts
 *
 * Unit tests for runDataAcquire, the data front door's ladder orchestration. The
 * rungs are INJECTED fakes (no browser/network/registry), so these assert the pure
 * climb behavior: a structured-data waterfall satisfies the intent at tier 1 and the
 * specialist is never reached; a markdown floor fails the intent-aware success check
 * (F5) and the loop climbs to the tier-6 specialist; an inapplicable specialist after
 * a floor yields a LOUD blocked outcome; and a needle the waterfall data lacks forces
 * the same climb even though the waterfall returned non-empty structured data.
 */

import { describe, it, expect } from "vitest";
import type { AcquireResult } from "@hypercrawl/core";
import { runDataAcquire, type DataAcquireDeps } from "./acquire-tool.js";

/**
 * Build injected deps around a fixed waterfall result + specialist behavior, and a
 * spy flag that records whether the specialist rung was actually reached — the way
 * we prove the climb did (or did NOT) happen without any real rung.
 */
function makeDeps(opts: {
  waterfall: AcquireResult;
  specialist: string | null;
  specialistCostUsd?: number;
}): { deps: DataAcquireDeps; specialistCalled: () => boolean } {
  let called = false;
  const deps: DataAcquireDeps = {
    runWaterfall: async () => opts.waterfall,
    runSpecialist: async () => {
      called = true;
      return opts.specialist;
    },
    ...(opts.specialistCostUsd !== undefined ? { specialistCostUsd: opts.specialistCostUsd } : {}),
  };
  return { deps, specialistCalled: () => called };
}

describe("runDataAcquire", () => {
  it("(a) structured-data waterfall satisfies the data intent at tier 1; specialist is NOT reached", async () => {
    // The hydration rung returns real structured data -> the data intent is satisfied
    // at tier 1, so acquire() returns without ever climbing to the specialist.
    const { deps, specialistCalled } = makeDeps({
      waterfall: { source: "hydration", data: { price: 9 } },
      specialist: "<html>should-not-be-used</html>",
    });

    const outcome = await runDataAcquire("https://shop.example/item", {}, deps);

    expect(outcome.blocked).toBe(false);
    expect(outcome.tier).toBe(1);
    expect(outcome.via).toBe("hydration");
    expect(outcome.data).toEqual({ price: 9 });
    // The specialist rung must never have run — the waterfall already won.
    expect(specialistCalled()).toBe(false);
  });

  it("(b) markdown FLOOR fails the data intent (F5) -> climbs to the tier-6 specialist", async () => {
    // The waterfall returns only the boilerplate markdown floor. For a data intent
    // succeeded() rejects the floor, so the loop climbs; the specialist returns HTML,
    // which satisfies the data intent at tier 6.
    const { deps, specialistCalled } = makeDeps({
      waterfall: { source: "markdown", markdown: "boilerplate" },
      specialist: "<html>x</html>",
    });

    const outcome = await runDataAcquire("https://www.linkedin.com/in/x", {}, deps);

    expect(outcome.blocked).toBe(false);
    expect(outcome.tier).toBe(6);
    expect(outcome.via).toBe("specialist");
    expect(outcome.data).toBe("<html>x</html>");
    expect(specialistCalled()).toBe(true);
  });

  it("(c) markdown floor + inapplicable specialist (null) -> LOUD blocked outcome, via 'none'", async () => {
    // The waterfall floor fails the intent AND the specialist is inapplicable (null =
    // skip), so no rung satisfies the intent: acquire() fails loudly rather than
    // silently returning boilerplate.
    const { deps } = makeDeps({
      waterfall: { source: "markdown", markdown: "boilerplate" },
      specialist: null,
    });

    const outcome = await runDataAcquire("https://no-specialist.example/", {}, deps);

    expect(outcome.blocked).toBe(true);
    expect(outcome.via).toBe("none");
    expect(outcome.data).toBeUndefined();
    // A reason is always surfaced on the loud outcome.
    expect(outcome.reason).toBeTruthy();
  });

  it("(d) needle absent from the waterfall data -> climbs to the specialist that has it", async () => {
    // The waterfall returns non-empty structured data, but it does NOT contain the
    // requested needle -> the intent is not satisfied and the loop climbs. The
    // specialist HTML contains the needle, so it satisfies the intent at tier 6.
    const { deps, specialistCalled } = makeDeps({
      waterfall: { source: "hydration", data: { price: 9 } },
      specialist: "<html>sku-123</html>",
    });

    const outcome = await runDataAcquire(
      "https://shop.example/item",
      { needle: "sku" },
      deps,
    );

    expect(specialistCalled()).toBe(true);
    expect(outcome.blocked).toBe(false);
    expect(outcome.tier).toBe(6);
    expect(outcome.via).toBe("specialist");
  });
});
