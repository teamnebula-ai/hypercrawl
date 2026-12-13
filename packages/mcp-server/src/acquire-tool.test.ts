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
import type { PlatformResult } from "@hypercrawl/platforms";
import { runDataAcquire, type DataAcquireDeps, type DataAcquireMemory } from "./acquire-tool.js";

/**
 * A stand-in platform provider result (rung 6). `marker` is carried BOTH as the
 * single record's field and as the optional html rendering, so a test can assert
 * on the structured `data` the ladder now returns while the marker stays readable.
 */
function platformResult(marker: string): PlatformResult {
  return {
    kind: "profile",
    records: [{ id: "rec-1", fields: { marker } }],
    html: marker,
    costUsd: 0,
    engine: "test",
  };
}

/**
 * Build injected deps around a fixed waterfall result + specialist behavior, and a
 * spy flag that records whether the specialist rung was actually reached — the way
 * we prove the climb did (or did NOT) happen without any real rung.
 */
function makeDeps(opts: {
  waterfall: AcquireResult;
  specialist: PlatformResult | null;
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
      specialist: platformResult("<html>should-not-be-used</html>"),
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
    // succeeded() rejects the floor, so the loop climbs; the platform provider
    // returns structured records, which satisfy the data intent at tier 6.
    const { deps, specialistCalled } = makeDeps({
      waterfall: { source: "markdown", markdown: "boilerplate" },
      specialist: platformResult("<html>x</html>"),
    });

    const outcome = await runDataAcquire("https://www.linkedin.com/in/x", {}, deps);

    expect(outcome.blocked).toBe(false);
    expect(outcome.tier).toBe(6);
    expect(outcome.via).toBe("specialist");
    expect(outcome.data).toEqual([{ id: "rec-1", fields: { marker: "<html>x</html>" } }]);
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
    // provider's records contain the needle, so it satisfies the intent at tier 6.
    const { deps, specialistCalled } = makeDeps({
      waterfall: { source: "hydration", data: { price: 9 } },
      specialist: platformResult("<html>sku-123</html>"),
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

describe("runDataAcquire — cold-start + capability memory (FU1)", () => {
  it("hasSpecialist steers the cold-start start rung to the specialist (skips the waterfall)", async () => {
    let waterfallCalled = false;
    let specialistCalled = false;
    const deps: DataAcquireDeps = {
      runWaterfall: async () => {
        waterfallCalled = true;
        return { source: "markdown", markdown: "floor" };
      },
      runSpecialist: async () => {
        specialistCalled = true;
        return platformResult("<html>x</html>");
      },
      hasSpecialist: true, // cold-start -> rung 6 -> the waterfall is sliced out
    };
    const outcome = await runDataAcquire("https://www.linkedin.com/in/x", {}, deps);
    expect(waterfallCalled).toBe(false);
    expect(specialistCalled).toBe(true);
    expect(outcome.tier).toBe(6);
    expect(outcome.via).toBe("specialist");
  });

  it("memory.startRung sets the start rung and every non-skip attempt is recorded", async () => {
    const records: Array<{ tier: number; kind: string }> = [];
    let startArgs: string[] = [];
    const store: DataAcquireMemory = {
      startRung: async (t, d, p) => {
        startArgs = [t, d, p];
        return 1; // start at the waterfall -> full ladder
      },
      record: async (_t, _d, _p, tier, outcome) => {
        records.push({ tier, kind: outcome.kind });
      },
    };
    let waterfallCalled = false;
    const deps: DataAcquireDeps = {
      runWaterfall: async () => {
        waterfallCalled = true;
        return { source: "markdown", markdown: "floor" }; // fails the data intent
      },
      runSpecialist: async () => platformResult("<html>x</html>"),
      memory: { store, tenantId: "t1", domain: "shop.example", pageType: "" },
    };
    const outcome = await runDataAcquire("https://shop.example/item", {}, deps);
    expect(waterfallCalled).toBe(true);
    expect(outcome.tier).toBe(6);
    expect(startArgs).toEqual(["t1", "shop.example", ""]);
    // the floor waterfall is a failure; the specialist that won is a success
    expect(records).toEqual([
      { tier: 1, kind: "failure" },
      { tier: 6, kind: "success" },
    ]);
  });

  it("a memory.startRung failure falls back to the cold-start rung (non-fatal)", async () => {
    let waterfallCalled = false;
    const store: DataAcquireMemory = {
      startRung: async () => {
        throw new Error("db down");
      },
      record: async () => {},
    };
    const deps: DataAcquireDeps = {
      runWaterfall: async () => {
        waterfallCalled = true;
        return { source: "hydration", data: { price: 9 } };
      },
      runSpecialist: async () => null,
      memory: { store, tenantId: "t1", domain: "d", pageType: "" },
      hasSpecialist: false, // cold-start -> 0 -> full ladder, so the waterfall runs
    };
    const outcome = await runDataAcquire("https://shop.example/item", {}, deps);
    expect(waterfallCalled).toBe(true);
    expect(outcome.blocked).toBe(false);
    expect(outcome.tier).toBe(1);
  });

  it("a memory.record failure does not break the acquisition result (non-fatal)", async () => {
    const store: DataAcquireMemory = {
      startRung: async () => 1,
      record: async () => {
        throw new Error("write failed");
      },
    };
    const deps: DataAcquireDeps = {
      runWaterfall: async () => ({ source: "hydration", data: { price: 9 } }),
      runSpecialist: async () => null,
      memory: { store, tenantId: "t1", domain: "d", pageType: "" },
    };
    const outcome = await runDataAcquire("https://shop.example/item", {}, deps);
    expect(outcome.blocked).toBe(false);
    expect(outcome.data).toEqual({ price: 9 });
  });

  it("a transient agent stop (timeout/error) is a FLAKE — not recorded (F3)", async () => {
    const records: Array<{ tier: number; kind: string }> = [];
    const store: DataAcquireMemory = {
      startRung: async () => 1, // full ladder
      record: async (_t, _d, _p, tier, o) => {
        records.push({ tier, kind: o.kind });
      },
    };
    const deps: DataAcquireDeps = {
      runWaterfall: async () => ({ source: "markdown", markdown: "floor" }), // real failure
      runAgent: async () => ({
        via: "agent",
        data: undefined,
        blocked: true,
        reason: "timeout", // transient -> flake, must NOT be recorded
        costUsd: 0,
        slotSeconds: 8,
      }),
      runSpecialist: async () => platformResult("<html>x</html>"), // success
      memory: { store, tenantId: "t1", domain: "d", pageType: "" },
    };
    const outcome = await runDataAcquire("https://shop.example/i", {}, deps);
    expect(outcome.tier).toBe(6);
    // the tier-3 agent timeout is a flake and is skipped; only the waterfall
    // failure and the specialist success are recorded (a blip can't demote tier 3).
    expect(records).toEqual([
      { tier: 1, kind: "failure" },
      { tier: 6, kind: "success" },
    ]);
  });

  it("accepts and threads the maxUsd / maxSlotSeconds budgets without breaking", async () => {
    // The data rungs are cheap (waterfall $0/0s, specialist reports only USD), so a
    // budget rarely trips here; the meaningful short-circuit is exercised in
    // acquire.test.ts and becomes active once the expensive agent/vision rungs land.
    const deps: DataAcquireDeps = {
      runWaterfall: async () => ({ source: "hydration", data: { price: 9 } }),
      runSpecialist: async () => null,
      maxUsd: 1,
      maxSlotSeconds: 30,
    };
    const outcome = await runDataAcquire("https://shop.example/item", {}, deps);
    expect(outcome.blocked).toBe(false);
    expect(outcome.tier).toBe(1);
  });
});

describe("runDataAcquire — extract/agent/vision rungs (FU2)", () => {
  it("stops at the extract rung (tier 2) when it satisfies the intent; agent not reached", async () => {
    let agentCalled = false;
    const deps: DataAcquireDeps = {
      runWaterfall: async () => ({ source: "markdown", markdown: "floor" }), // fails data intent
      runExtract: async () => ({ via: "extract", data: { price: ["$9"] }, costUsd: 0, slotSeconds: 0 }),
      runAgent: async () => {
        agentCalled = true;
        return { via: "agent", data: { ok: true }, costUsd: 0, slotSeconds: 5 };
      },
      runSpecialist: async () => null,
    };
    const outcome = await runDataAcquire("https://shop.example/i", {}, deps);
    expect(outcome.tier).toBe(2);
    expect(outcome.via).toBe("extract");
    expect(agentCalled).toBe(false);
  });

  it("climbs waterfall -> extract(skip) -> agent(blocked) -> vision(win) in cost order", async () => {
    const order: string[] = [];
    const deps: DataAcquireDeps = {
      runWaterfall: async () => {
        order.push("waterfall");
        return { source: "markdown", markdown: "floor" };
      },
      runExtract: async () => {
        order.push("extract");
        return null; // no learned tool -> skip
      },
      runAgent: async () => {
        order.push("agent");
        return { via: "agent", data: undefined, blocked: true, reason: "max_steps", costUsd: 0, slotSeconds: 8 };
      },
      runVision: async () => {
        order.push("vision");
        return { via: "vision", data: "the answer", costUsd: 0.5, slotSeconds: 3 };
      },
      runSpecialist: async () => {
        order.push("specialist");
        return platformResult("<html>x</html>");
      },
    };
    const outcome = await runDataAcquire("https://shop.example/i", {}, deps);
    expect(outcome.tier).toBe(5);
    expect(outcome.via).toBe("vision");
    expect(order).toEqual(["waterfall", "extract", "agent", "vision"]); // specialist not reached
    expect(outcome.costUsd).toBeCloseTo(0.5, 5); // only vision has a $ cost
    expect(outcome.slotSeconds).toBe(11); // agent 8 + vision 3
  });

  it("forwards the REMAINING budget to the agent then vision rungs (no per-acquire overshoot)", async () => {
    // The DOM agent defaults to a PAID model, so a paid agent rung followed by a paid
    // vision rung would each spend up to the full maxUsd — blowing the per-acquire
    // budget — unless each is told how much is LEFT. Assert vision sees maxUsd minus
    // what the agent already spent.
    const seen: Array<number | undefined> = [];
    const deps: DataAcquireDeps = {
      runWaterfall: async () => ({ source: "markdown", markdown: "floor" }),
      runAgent: async (_u, remaining) => {
        seen.push(remaining?.maxUsd); // full budget on first paid rung
        return { via: "agent", data: undefined, blocked: true, reason: "max_steps", costUsd: 0.6, slotSeconds: 2 };
      },
      runVision: async (_u, remaining) => {
        seen.push(remaining?.maxUsd); // budget left after the agent's $0.6
        return { via: "vision", data: "the answer", costUsd: 0.3, slotSeconds: 1 };
      },
      runSpecialist: async () => platformResult("<html>x</html>"),
      maxUsd: 1.0,
    };
    const outcome = await runDataAcquire("https://shop.example/i", {}, deps);
    expect(outcome.via).toBe("vision");
    expect(seen[0]).toBeCloseTo(1.0, 5); // agent: full budget
    expect(seen[1]).toBeCloseTo(0.4, 5); // vision: 1.0 - 0.6 (was the full 1.0 before the fix)
    expect(outcome.costUsd).toBeCloseTo(0.9, 5); // agent 0.6 + vision 0.3, within maxUsd
  });

  it("omitting the optional runners keeps the 2-rung [waterfall, specialist] ladder", async () => {
    const order: string[] = [];
    const deps: DataAcquireDeps = {
      runWaterfall: async () => {
        order.push("waterfall");
        return { source: "markdown", markdown: "floor" };
      },
      runSpecialist: async () => {
        order.push("specialist");
        return platformResult("<html>x</html>");
      },
    };
    const outcome = await runDataAcquire("https://shop.example/i", {}, deps);
    expect(order).toEqual(["waterfall", "specialist"]);
    expect(outcome.tier).toBe(6);
  });

  it("the SoM rung (tier 4) sits between agent and vision; a fallthrough (null) climbs to vision", async () => {
    const order: string[] = [];
    const deps: DataAcquireDeps = {
      runWaterfall: async () => {
        order.push("waterfall");
        return { source: "markdown", markdown: "floor" };
      },
      runAgent: async () => {
        order.push("agent");
        return { via: "agent", data: undefined, blocked: true, reason: "max_steps", costUsd: 0, slotSeconds: 2 };
      },
      runSom: async () => {
        order.push("som");
        return null; // fallthrough -> climb to vision
      },
      runVision: async () => {
        order.push("vision");
        return { via: "vision", data: "answer", costUsd: 0.3, slotSeconds: 1 };
      },
      runSpecialist: async () => {
        order.push("specialist");
        return platformResult("<html>x</html>");
      },
    };
    const outcome = await runDataAcquire("https://shop.example/i", {}, deps);
    expect(order).toEqual(["waterfall", "agent", "som", "vision"]); // som between agent and vision
    expect(outcome.tier).toBe(5);
    expect(outcome.via).toBe("vision");
  });

  it("the SoM rung satisfies the intent and stops the climb (via 'som')", async () => {
    const deps: DataAcquireDeps = {
      runWaterfall: async () => ({ source: "markdown", markdown: "floor" }),
      runAgent: async () => ({ via: "agent", data: undefined, blocked: true, reason: "max_steps", costUsd: 0, slotSeconds: 1 }),
      runSom: async () => ({ via: "som", data: { price: 9 }, costUsd: 0, slotSeconds: 4, blocked: false }),
      runVision: async () => {
        throw new Error("must not reach vision");
      },
      runSpecialist: async () => null,
    };
    const outcome = await runDataAcquire("https://shop.example/i", {}, deps);
    expect(outcome.tier).toBe(4);
    expect(outcome.via).toBe("som");
    expect(outcome.data).toEqual({ price: 9 });
  });
});

describe("runDataAcquire — default budget + SoM cost (W4)", () => {
  it("applies the default per-acquire maxUsd when the caller sets none, stopping the climb", async () => {
    const prev = process.env.HYPERCRAWL_ACQUIRE_MAX_USD;
    delete process.env.HYPERCRAWL_ACQUIRE_MAX_USD;
    try {
      let visionCalled = false;
      const seen: Array<number | undefined> = [];
      const deps: DataAcquireDeps = {
        runWaterfall: async () => ({ source: "markdown", markdown: "floor" }),
        runAgent: async (_u, remaining) => {
          seen.push(remaining?.maxUsd);
          return { via: "agent", data: undefined, blocked: true, reason: "max_usd", costUsd: 0.5, slotSeconds: 4 };
        },
        runVision: async () => {
          visionCalled = true;
          return { via: "vision", data: "x", costUsd: 0.3, slotSeconds: 1 };
        },
        runSpecialist: async () => null,
      };
      const outcome = await runDataAcquire("https://shop.example/i", {}, deps);
      expect(seen).toEqual([0.5]); // the default cap was threaded as `remaining`
      expect(visionCalled).toBe(false);
      expect(outcome).toMatchObject({ blocked: true, reason: "usd_budget_exhausted" });
      expect(outcome.costUsd).toBeCloseTo(0.5);
    } finally {
      if (prev === undefined) delete process.env.HYPERCRAWL_ACQUIRE_MAX_USD;
      else process.env.HYPERCRAWL_ACQUIRE_MAX_USD = prev;
    }
  });

  it("HYPERCRAWL_ACQUIRE_MAX_USD overrides the default cap", async () => {
    const prev = process.env.HYPERCRAWL_ACQUIRE_MAX_USD;
    process.env.HYPERCRAWL_ACQUIRE_MAX_USD = "2";
    try {
      const seen: Array<number | undefined> = [];
      const deps: DataAcquireDeps = {
        runWaterfall: async () => ({ source: "markdown", markdown: "floor" }),
        runAgent: async (_u, remaining) => {
          seen.push(remaining?.maxUsd);
          return { via: "agent", data: { ok: true }, costUsd: 0.1, slotSeconds: 1 };
        },
        runSpecialist: async () => null,
      };
      await runDataAcquire("https://shop.example/i", {}, deps);
      expect(seen).toEqual([2]);
    } finally {
      if (prev === undefined) delete process.env.HYPERCRAWL_ACQUIRE_MAX_USD;
      else process.env.HYPERCRAWL_ACQUIRE_MAX_USD = prev;
    }
  });

  it("threads the remaining budget to the SoM rung and records its USD", async () => {
    const seen: Array<number | undefined> = [];
    const deps: DataAcquireDeps = {
      runWaterfall: async () => ({ source: "markdown", markdown: "floor" }),
      runAgent: async () => ({ via: "agent", data: undefined, blocked: true, reason: "max_steps", costUsd: 0.2, slotSeconds: 2 }),
      runSom: async (_u, remaining) => {
        seen.push(remaining?.maxUsd);
        return { via: "som", data: { price: 9 }, costUsd: 0.15, slotSeconds: 3, blocked: false };
      },
      runSpecialist: async () => null,
      maxUsd: 1,
    };
    const outcome = await runDataAcquire("https://shop.example/i", {}, deps);
    expect(seen[0]).toBeCloseTo(0.8);
    expect(outcome.via).toBe("som");
    expect(outcome.attempts.find((a) => a.via === "som")?.costUsd).toBe(0.15);
    expect(outcome.costUsd).toBeCloseTo(0.35);
  });
});
