/**
 * @hypercrawl/core — acquire.test.ts
 *
 * Unit tests for the capability-ladder orchestrator. Rungs are injected fakes, so
 * these run with no browser/network/LLM. We cover:
 *   - isEmptyData (the emptiness rule the predicate leans on)
 *   - succeeded (the INTENT-AWARE predicate, F5): markdown floor is a failure for
 *     a data/extract intent; empty payloads fail; a blocked agent fails; needle
 *   - acquire (the loop): visits rungs in order, climbs past the floor (F5),
 *     records cost per rung + total, budget short-circuits the climb, exhausted
 *     -> loud blocked with reason + highest tier, throwing/inapplicable rungs
 */

import { describe, it, expect } from "vitest";
import {
  acquire,
  succeeded,
  isEmptyData,
  containsNeedle,
  normalizeForMatch,
  attachPartialCost,
  defaultAcquireMaxUsd,
  DEFAULT_ACQUIRE_MAX_USD,
  type Intent,
  type LadderRung,
  type RungResult,
  type Tier,
} from "./acquire.js";

/** Build a rung from a fixed result (or a function for throw/side-effect cases). */
function rung(
  tier: Tier,
  result: RungResult | null | ((url: string, intent: Intent) => Promise<RungResult | null>),
): LadderRung {
  return {
    tier,
    run: typeof result === "function" ? result : async () => result,
  };
}

describe("isEmptyData", () => {
  it("treats nullish, blank strings, and empty containers as empty", () => {
    expect(isEmptyData(undefined)).toBe(true);
    expect(isEmptyData(null)).toBe(true);
    expect(isEmptyData("")).toBe(true);
    expect(isEmptyData("   ")).toBe(true);
    expect(isEmptyData([])).toBe(true);
    expect(isEmptyData({})).toBe(true);
  });

  it("treats an all-empty extract result as empty", () => {
    expect(isEmptyData({ price: [], sku: [] })).toBe(true);
    expect(isEmptyData([[], [], ""])).toBe(true);
  });

  it("treats any present value as non-empty", () => {
    expect(isEmptyData("x")).toBe(false);
    expect(isEmptyData(0)).toBe(false);
    expect(isEmptyData(false)).toBe(false);
    expect(isEmptyData(["a"])).toBe(false);
    expect(isEmptyData({ price: ["$9"] })).toBe(false);
    // partial extract (one field present) is non-empty
    expect(isEmptyData({ price: ["$9"], sku: [] })).toBe(false);
  });
});

describe("succeeded (intent-aware predicate, F5)", () => {
  it("markdown intent: any non-empty markdown succeeds; blank fails", () => {
    expect(succeeded({ kind: "markdown" }, { via: "markdown", markdown: "hello", costUsd: 0 })).toBe(true);
    expect(succeeded({ kind: "markdown" }, { via: "markdown", markdown: "  ", costUsd: 0 })).toBe(false);
    expect(succeeded({ kind: "markdown" }, { via: "markdown", costUsd: 0 })).toBe(false);
  });

  it("data intent: the markdown floor is NOT success (F5 core)", () => {
    // a floor with page text but no structured data must fail a data intent
    expect(
      succeeded({ kind: "data" }, { via: "markdown", markdown: "lots of text", costUsd: 0 }),
    ).toBe(false);
  });

  it("data intent: real structured data succeeds", () => {
    expect(
      succeeded({ kind: "data" }, { via: "hydration", data: { price: 9.99 }, costUsd: 0 }),
    ).toBe(true);
    expect(
      succeeded({ kind: "data" }, { via: "api-replay", data: [{ id: 1 }], costUsd: 0 }),
    ).toBe(true);
  });

  it("data intent: empty data fails", () => {
    expect(succeeded({ kind: "data" }, { via: "hydration", data: {}, costUsd: 0 })).toBe(false);
    expect(succeeded({ kind: "data" }, { via: "api-replay", data: null, costUsd: 0 })).toBe(false);
  });

  it("data intent: a BLOCKED rung is not success even with data-shaped chatter", () => {
    // a blocked vision rung (max_steps) whose finalText holds narration must be
    // rejected — a hard block did not cleanly produce a result.
    expect(
      succeeded(
        { kind: "data" },
        { via: "vision", data: "some model narration", blocked: true, reason: "max_steps", costUsd: 0 },
      ),
    ).toBe(false);
    // extract intent behaves the same
    expect(
      succeeded({ kind: "extract" }, { via: "agent", data: { x: 1 }, blocked: true, costUsd: 0 }),
    ).toBe(false);
  });

  it("data intent: needle must appear in the data", () => {
    const r: RungResult = { via: "hydration", data: { sku: "ABC-123" }, costUsd: 0 };
    expect(succeeded({ kind: "data", needle: "ABC-123" }, r)).toBe(true);
    expect(succeeded({ kind: "data", needle: "ZZZ-999" }, r)).toBe(false);
  });

  it("extract intent: an all-empty extraction fails, a partial one succeeds", () => {
    expect(
      succeeded({ kind: "extract" }, { via: "extract", data: { price: [], sku: [] }, costUsd: 0 }),
    ).toBe(false);
    expect(
      succeeded({ kind: "extract" }, { via: "extract", data: { price: ["$9"], sku: [] }, costUsd: 0 }),
    ).toBe(true);
  });

  it("interact intent: a blocked (max_steps) agent fails; a finished one succeeds", () => {
    expect(
      succeeded(
        { kind: "interact", goal: "log in" },
        { via: "agent", data: undefined, blocked: true, reason: "max_steps", costUsd: 0 },
      ),
    ).toBe(false);
    expect(
      succeeded(
        { kind: "interact", goal: "log in" },
        { via: "agent", data: { ok: true }, costUsd: 0 },
      ),
    ).toBe(true);
  });
});

describe("acquire (ladder loop)", () => {
  it("returns the first rung that satisfies the intent", async () => {
    const ladder = [
      rung(0, { via: "hydration", data: { price: 9.99 }, costUsd: 0 }),
      rung(2, async () => {
        throw new Error("must not reach rung 2");
      }),
    ];
    const out = await acquire("https://shop.test/p", { kind: "data" }, { ladder });
    expect(out.blocked).toBe(false);
    expect(out.tier).toBe(0);
    expect(out.via).toBe("hydration");
    expect(out.data).toEqual({ price: 9.99 });
    expect(out.attempts).toHaveLength(1);
    expect(out.attempts[0]).toMatchObject({ tier: 0, via: "hydration", ok: true });
  });

  it("F5: climbs past the markdown floor for a data intent to a rung with real data", async () => {
    const ladder = [
      rung(0, { via: "markdown", markdown: "boilerplate, no price", costUsd: 0 }), // floor
      rung(2, { via: "extract", data: { price: ["$9.99"] }, costUsd: 0 }),
    ];
    const out = await acquire("https://shop.test/p", { kind: "data" }, { ladder });
    expect(out.blocked).toBe(false);
    expect(out.tier).toBe(2);
    expect(out.via).toBe("extract");
    expect(out.data).toEqual({ price: ["$9.99"] });
    // the floor was tried AND rejected before the climb
    expect(out.attempts[0]).toMatchObject({ tier: 0, via: "markdown", ok: false });
    expect(out.attempts[1]).toMatchObject({ tier: 2, via: "extract", ok: true });
  });

  it("markdown intent accepts the floor and stops at rung 0", async () => {
    const ladder = [
      rung(0, { via: "markdown", markdown: "the page text", costUsd: 0 }),
      rung(2, async () => {
        throw new Error("must not climb for a markdown intent");
      }),
    ];
    const out = await acquire("https://x.test", { kind: "markdown" }, { ladder });
    expect(out.tier).toBe(0);
    expect(out.via).toBe("markdown");
    expect(out.markdown).toBe("the page text");
    expect(out.blocked).toBe(false);
  });

  it("accumulates cost per rung and reports the total", async () => {
    const ladder = [
      rung(0, { via: "markdown", markdown: "floor", costUsd: 0.01 }), // fails data intent
      rung(2, { via: "extract", data: {}, costUsd: 0.02 }), // empty → fails
      rung(3, { via: "agent", data: { ok: true }, costUsd: 0.5 }), // succeeds
    ];
    const out = await acquire("https://x.test", { kind: "data" }, { ladder });
    expect(out.via).toBe("agent");
    expect(out.tier).toBe(3);
    expect(out.costUsd).toBeCloseTo(0.53, 5);
    expect(out.attempts.map((a) => a.costUsd)).toEqual([0.01, 0.02, 0.5]);
  });

  it("budget short-circuits the climb BEFORE the next rung runs", async () => {
    let rung2Ran = false;
    const ladder: LadderRung[] = [
      rung(0, { via: "markdown", markdown: "floor", costUsd: 0.6 }), // fails data, costs 0.6
      {
        tier: 2,
        run: async () => {
          rung2Ran = true;
          return { via: "extract", data: { a: 1 }, costUsd: 0.5 };
        },
      },
    ];
    const out = await acquire("https://x.test", { kind: "data" }, { ladder, maxUsd: 0.5 });
    expect(out.blocked).toBe(true);
    expect(out.reason).toBe("usd_budget_exhausted");
    expect(rung2Ran).toBe(false);
    expect(out.costUsd).toBeCloseTo(0.6, 5);
    expect(out.via).toBe("none");
  });

  it("passes each rung the REMAINING budget (total minus what prior rungs spent)", async () => {
    // A budget that only reports after the fact is not a budget: a rung must be told
    // how much is LEFT so it can cap its own spend, not the full per-acquire total.
    // Otherwise two expensive rungs each capped at the full maxUsd overshoot it.
    const seen: Array<{ maxUsd?: number; maxSlotSeconds?: number }> = [];
    const ladder: LadderRung[] = [
      // rung 1: spends $0.6 + 4 slot-seconds, fails the data intent -> climb.
      {
        tier: 1,
        run: async (_u, _i, remaining) => {
          seen.push({ ...remaining });
          return { via: "agent", data: undefined, blocked: true, reason: "max_steps", costUsd: 0.6, slotSeconds: 4 };
        },
      },
      // rung 5: records the remaining budget it was handed, then succeeds.
      {
        tier: 5,
        run: async (_u, _i, remaining) => {
          seen.push({ ...remaining });
          return { via: "vision", data: { ok: true }, costUsd: 0.3, slotSeconds: 2 };
        },
      },
    ];
    const out = await acquire("https://x.test", { kind: "data" }, { ladder, maxUsd: 1.0, maxSlotSeconds: 10 });
    expect(out.via).toBe("vision");
    // First rung sees the full budget; the second sees the budget minus rung 1's spend.
    expect(seen[0]!.maxUsd).toBeCloseTo(1.0, 5);
    expect(seen[0]!.maxSlotSeconds).toBeCloseTo(10, 5);
    expect(seen[1]!.maxUsd).toBeCloseTo(0.4, 5); // 1.0 - 0.6
    expect(seen[1]!.maxSlotSeconds).toBeCloseTo(6, 5); // 10 - 4
  });

  it("omits a budget axis from `remaining` when it was not set", async () => {
    let seen: { maxUsd?: number; maxSlotSeconds?: number } | undefined;
    const ladder: LadderRung[] = [
      {
        tier: 0,
        run: async (_u, _i, remaining) => {
          seen = { ...remaining };
          return { via: "hydration", data: { ok: true }, costUsd: 0 };
        },
      },
    ];
    await acquire("https://x.test", { kind: "data" }, { ladder }); // no budgets set
    expect(seen).toEqual({}); // neither axis present -> the rung keeps its own default cap
  });

  it("tracks slot-seconds per rung and totals them on the outcome (F2)", async () => {
    const ladder = [
      rung(0, { via: "markdown", markdown: "floor", costUsd: 0, slotSeconds: 0 }), // cheap, fails data
      rung(3, { via: "agent", data: { ok: true }, costUsd: 0, slotSeconds: 12 }), // Hermes slot
    ];
    const out = await acquire("https://x.test", { kind: "data" }, { ladder });
    expect(out.via).toBe("agent");
    expect(out.slotSeconds).toBe(12);
    expect(out.attempts.map((a) => a.slotSeconds)).toEqual([0, 12]);
  });

  it("the slot-seconds budget short-circuits the climb independently of USD (F2)", async () => {
    let rung5Ran = false;
    const ladder: LadderRung[] = [
      // rung 3 is $0 in USD but burns 20 slot-seconds and fails the data intent
      rung(3, { via: "agent", data: undefined, blocked: true, reason: "max_steps", costUsd: 0, slotSeconds: 20 }),
      {
        tier: 5,
        run: async () => {
          rung5Ran = true;
          return { via: "vision", data: { ok: true }, costUsd: 1.0, slotSeconds: 5 };
        },
      },
    ];
    // No USD budget would ever trip (rung 3 is $0) — only the slot axis catches it.
    const out = await acquire("https://x.test", { kind: "data" }, { ladder, maxSlotSeconds: 15 });
    expect(out.blocked).toBe(true);
    expect(out.reason).toBe("slot_budget_exhausted");
    expect(rung5Ran).toBe(false);
    expect(out.slotSeconds).toBe(20);
    expect(out.costUsd).toBe(0);
  });

  it("a missing slotSeconds defaults to 0 in the ledger", async () => {
    const ladder = [rung(0, { via: "hydration", data: { ok: true }, costUsd: 0 })]; // no slotSeconds
    const out = await acquire("https://x.test", { kind: "data" }, { ladder });
    expect(out.slotSeconds).toBe(0);
    expect(out.attempts[0]?.slotSeconds).toBe(0);
  });

  it("exhausted ladder → loud blocked with the last rung reason and highest tier", async () => {
    const ladder = [
      rung(0, { via: "markdown", markdown: "floor", costUsd: 0 }),
      rung(2, { via: "extract", data: {}, costUsd: 0, reason: "no fields matched" }),
    ];
    const out = await acquire("https://x.test", { kind: "data" }, { ladder });
    expect(out.blocked).toBe(true);
    expect(out.via).toBe("none");
    expect(out.tier).toBe(2);
    expect(out.reason).toBe("no fields matched");
    expect(out.attempts).toHaveLength(2);
  });

  it("surfaces a hard block reason when a rung reports blocked", async () => {
    const ladder = [
      rung(3, { via: "agent", data: undefined, blocked: true, reason: "authwall", costUsd: 0.2 }),
    ];
    const out = await acquire("https://x.test", { kind: "interact", goal: "read" }, { ladder });
    expect(out.blocked).toBe(true);
    expect(out.reason).toBe("authwall");
    expect(out.tier).toBe(3);
  });

  it("a throwing rung is recorded and the climb continues", async () => {
    const ladder = [
      rung(0, async () => {
        throw new Error("boom");
      }),
      rung(2, { via: "extract", data: { ok: true }, costUsd: 0 }),
    ];
    const out = await acquire("https://x.test", { kind: "data" }, { ladder });
    expect(out.blocked).toBe(false);
    expect(out.tier).toBe(2);
    expect(out.attempts[0]).toMatchObject({ tier: 0, via: "skip", ok: false });
    expect(out.attempts[0]?.reason).toContain("boom");
  });

  it("an inapplicable (null) rung is skipped, not treated as a block", async () => {
    const ladder = [
      rung(6, null), // e.g. no specialist matches this URL
      rung(0, { via: "hydration", data: { ok: true }, costUsd: 0 }),
    ];
    const out = await acquire("https://x.test", { kind: "data" }, { ladder });
    expect(out.blocked).toBe(false);
    expect(out.via).toBe("hydration");
    expect(out.attempts[0]).toMatchObject({ tier: 6, via: "skip", reason: "inapplicable" });
  });

  it("an empty ladder fails loudly without throwing", async () => {
    const out = await acquire("https://x.test", { kind: "data" }, { ladder: [] });
    expect(out.blocked).toBe(true);
    expect(out.via).toBe("none");
    expect(out.attempts).toHaveLength(0);
    expect(out.reason).toBe("no_rung_satisfied_intent");
  });
});

describe("acquire — refused proxy tunnel", () => {
  /**
   * Regression for the sbir.gov session of 2026-09-14: the residential vendor answers
   * CONNECT for .gov with 403, every rung hit the same wall, and the ladder spent its
   * whole slot budget rediscovering that before timing out. A refused tunnel must stop
   * the climb at the first rung and say so, but only when no later rung can draw a
   * different exit. With a multi-exit pool, one dead exit is what rotation is for.
   */
  const tunnelErr = new Error("page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://www.sbir.gov/");

  /** A six-rung ladder where every rung throws `err`, recording which tiers ran. */
  function throwingLadder(visited: Tier[], err: Error): LadderRung[] {
    return ([0, 1, 2, 3, 4, 5] as Tier[]).map((t) =>
      rung(t, async () => {
        visited.push(t);
        throw err;
      }),
    );
  }

  it("stops at the first rung for a bypass-listed host", async () => {
    const visited: Tier[] = [];
    const out = await acquire("https://www.sbir.gov/awards", { kind: "data" }, {
      ladder: throwingLadder(visited, tunnelErr),
      classifyTunnelFailure: () => "bypass_listed",
    });

    expect(visited).toEqual([0]); // never climbed
    expect(out.blocked).toBe(true);
    expect(out.reason).toMatch(/proxy_tunnel_blocked/);
    expect(out.reason).toMatch(/HYPERCRAWL_PROXY_BYPASS/);
    expect(out.via).toBe("none");
    expect(out.slotSeconds).toBe(0);
    expect(out.costUsd).toBe(0);
    expect(out.attempts).toHaveLength(1);
  });

  it("stops at the first rung when only one exit is configured", async () => {
    const visited: Tier[] = [];
    const out = await acquire("https://shop.example.com/p/1", { kind: "data" }, {
      ladder: throwingLadder(visited, tunnelErr),
      classifyTunnelFailure: () => "single_exit",
    });

    expect(visited).toEqual([0]);
    expect(out.blocked).toBe(true);
    expect(out.reason).toMatch(/proxy_tunnel_blocked/);
    expect(out.reason).toMatch(/one proxy exit/);
    expect(out.reason).toMatch(/HYPERCRAWL_PROXIES/);
  });

  it("climbs past a dead exit in a multi-exit pool and succeeds on the next rung", async () => {
    const visited: Tier[] = [];
    const ladder: LadderRung[] = [
      rung(0, async () => {
        visited.push(0);
        throw tunnelErr; // this rung drew the dead exit
      }),
      rung(1, async () => {
        visited.push(1);
        return { via: "extract", data: { ok: 1 }, costUsd: 0 }; // rotation drew a healthy one
      }),
    ];

    const out = await acquire("https://shop.example.com/p/1", { kind: "data" }, {
      ladder,
      classifyTunnelFailure: () => "rotatable",
    });

    expect(visited).toEqual([0, 1]);
    expect(out.blocked).toBe(false);
    expect(out.via).toBe("extract");
    expect(out.attempts[0]).toMatchObject({ tier: 0, via: "skip", ok: false });
    expect(out.attempts[0]?.reason).toMatch(/ERR_TUNNEL_CONNECTION_FAILED/);
  });

  it("with a multi-exit pool, climbs the whole ladder and reports the last error, not a policy block", async () => {
    const visited: Tier[] = [];
    const out = await acquire("https://shop.example.com/p/1", { kind: "data" }, {
      ladder: throwingLadder(visited, tunnelErr),
      classifyTunnelFailure: () => "rotatable",
    });

    expect(visited).toEqual([0, 1, 2, 3, 4, 5]);
    expect(out.blocked).toBe(true);
    expect(out.reason).not.toMatch(/proxy_tunnel_blocked/);
    expect(out.reason).toMatch(/ERR_TUNNEL_CONNECTION_FAILED/);
    expect(out.attempts).toHaveLength(6);
  });

  it("classifies from the environment when no classifier is injected", async () => {
    const saved = {
      bypass: process.env.HYPERCRAWL_PROXY_BYPASS,
      single: process.env.HYPERCRAWL_PROXY,
      pool: process.env.HYPERCRAWL_PROXIES,
      template: process.env.HYPERCRAWL_PROXY_TEMPLATE,
    };
    const restore = (k: string, v: string | undefined) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    };
    try {
      delete process.env.HYPERCRAWL_PROXY_BYPASS; // default list: .gov,.mil
      delete process.env.HYPERCRAWL_PROXY;
      delete process.env.HYPERCRAWL_PROXY_TEMPLATE;
      process.env.HYPERCRAWL_PROXIES = "http://a.proxy:1,http://b.proxy:2";

      const govVisited: Tier[] = [];
      const gov = await acquire("https://www.sbir.gov/awards", { kind: "data" }, {
        ladder: throwingLadder(govVisited, tunnelErr),
      });
      expect(govVisited).toEqual([0]);
      expect(gov.reason).toMatch(/proxy_tunnel_blocked/);

      const shopVisited: Tier[] = [];
      await acquire("https://shop.example.com/p/1", { kind: "data" }, {
        ladder: throwingLadder(shopVisited, tunnelErr),
      });
      expect(shopVisited).toEqual([0, 1, 2, 3, 4, 5]);
    } finally {
      restore("HYPERCRAWL_PROXY_BYPASS", saved.bypass);
      restore("HYPERCRAWL_PROXY", saved.single);
      restore("HYPERCRAWL_PROXIES", saved.pool);
      restore("HYPERCRAWL_PROXY_TEMPLATE", saved.template);
    }
  });

  it("still climbs past an ordinary rung error", async () => {
    const visited: Tier[] = [];
    const ladder: LadderRung[] = [
      rung(0, async () => {
        visited.push(0);
        throw new Error("navigation timeout");
      }),
      rung(1, async () => {
        visited.push(1);
        return { via: "extract", data: { ok: 1 }, costUsd: 0 };
      }),
    ];

    const out = await acquire("https://example.com", { kind: "data" }, { ladder });

    expect(visited).toEqual([0, 1]); // a normal failure is still worth escalating
    expect(out.blocked).toBe(false);
    expect(out.via).toBe("extract");
  });
});

describe("acquire: attempt detail", () => {
  it("copies a rung's underlying error message onto its attempt record", async () => {
    const out = await acquire("https://x.test", { kind: "data" }, {
      ladder: [
        rung(3, {
          via: "agent",
          costUsd: 0,
          blocked: true,
          reason: "error",
          detail: "The operation was aborted due to timeout",
        }),
      ],
    });
    expect(out.attempts[0]).toMatchObject({ reason: "error", detail: "The operation was aborted due to timeout" });
  });
});

describe("succeeded rejects prose-only agent answers for data goals", () => {
  const prose: RungResult = {
    via: "agent",
    data: "I'll read the Hacker News page.",
    costUsd: 0,
    prose: true,
  };

  it("data and extract intents need structured output, not narration", () => {
    expect(succeeded({ kind: "data", needle: "Hacker News" } as Intent, prose)).toBe(false);
    expect(succeeded({ kind: "extract" } as Intent, prose)).toBe(false);
  });

  it("interact still accepts a text answer", () => {
    expect(succeeded({ kind: "interact", goal: "say hi" } as Intent, prose)).toBe(true);
  });
});

describe("needle normalisation (W4)", () => {
  const r = (data: unknown): RungResult => ({ via: "extract", data, costUsd: 0 });

  it("matches across case, whitespace, HTML entities and JSON escapes", () => {
    expect(succeeded({ kind: "data", needle: "red  WIDGET" }, r({ name: "Red Widget" }))).toBe(true);
    expect(succeeded({ kind: "data", needle: "Tom & Jerry" }, r({ title: "Tom &amp; Jerry" }))).toBe(true);
    expect(succeeded({ kind: "data", needle: "Tom &amp; Jerry" }, r({ title: "Tom & Jerry" }))).toBe(true);
    expect(succeeded({ kind: "data", needle: "café" }, r({ name: "Caf\\u00e9" }))).toBe(true);
    expect(succeeded({ kind: "data", needle: "CAFÉ" }, r({ name: "caf&#233;" }))).toBe(true);
    expect(succeeded({ kind: "data", needle: 'say "hi"' }, r({ q: 'Say "hi"' }))).toBe(true);
    expect(succeeded({ kind: "extract", needle: "it's" }, r({ q: "It\u2019s" }))).toBe(true);
    expect(succeeded({ kind: "interact", goal: "g", needle: "Line one line two" }, r("line one\n  line two"))).toBe(true);
  });

  it("still rejects a genuinely absent needle", () => {
    expect(succeeded({ kind: "data", needle: "blue" }, r({ name: "Red Widget" }))).toBe(false);
  });

  it("keeps JSON-shaped needles working", () => {
    expect(containsNeedle({ sku: "W-1" }, '"sku":"W-1"')).toBe(true);
  });

  it("normalizeForMatch folds the forms together", () => {
    expect(normalizeForMatch("  A&nbsp;B\tC ")).toBe("a b c");
  });
});

describe("cost accounting (W4)", () => {
  it("a thrown rung's attached partial spend is recorded and counts toward the budget", async () => {
    const out = await acquire("https://x.test", { kind: "data" }, {
      maxUsd: 0.5,
      ladder: [
        rung(3, async () => {
          throw attachPartialCost(new Error("model 529"), 0.5, 12);
        }),
        rung(5, { via: "vision", data: { v: 1 }, costUsd: 0.1 }),
      ],
    });
    expect(out.attempts[0]).toMatchObject({ via: "skip", costUsd: 0.5, slotSeconds: 12, ok: false });
    expect(out.costUsd).toBe(0.5);
    // The partial spend exhausted the budget, so the vision rung never ran.
    expect(out).toMatchObject({ blocked: true, reason: "usd_budget_exhausted" });
    expect(out.attempts).toHaveLength(1);
  });

  it("a thrown rung with no attached spend still records 0", async () => {
    const out = await acquire("https://x.test", { kind: "data" }, {
      ladder: [rung(3, async () => { throw new Error("nope"); })],
    });
    expect(out.attempts[0]).toMatchObject({ costUsd: 0, slotSeconds: 0 });
  });

  it("defaultAcquireMaxUsd reads HYPERCRAWL_ACQUIRE_MAX_USD, else 0.50", () => {
    expect(DEFAULT_ACQUIRE_MAX_USD).toBe(0.5);
    expect(defaultAcquireMaxUsd({})).toBe(0.5);
    expect(defaultAcquireMaxUsd({ HYPERCRAWL_ACQUIRE_MAX_USD: "2" })).toBe(2);
    expect(defaultAcquireMaxUsd({ HYPERCRAWL_ACQUIRE_MAX_USD: "junk" })).toBe(0.5);
    expect(defaultAcquireMaxUsd({ HYPERCRAWL_ACQUIRE_MAX_USD: "-1" })).toBe(0.5);
    expect(defaultAcquireMaxUsd({ HYPERCRAWL_ACQUIRE_MAX_USD: "Infinity" })).toBe(Infinity);
  });
});

describe("text-verified rung (Phase 5 S2)", () => {
  const needleIntent: Intent = { kind: "data", needle: "Acme Widget Pro" };
  const verified = (over: Partial<RungResult> = {}): RungResult => ({
    via: "text-verified",
    data: { match: "Acme Widget Pro", text: "The Acme Widget Pro costs $49.", context: "..." },
    markdown: "# page",
    confidence: 0.6,
    costUsd: 0,
    slotSeconds: 0,
    ...over,
  });

  it("succeeds for a data intent, unlike the bare markdown floor", () => {
    expect(succeeded(needleIntent, verified())).toBe(true);
    expect(succeeded(needleIntent, { via: "markdown", markdown: "Acme Widget Pro", costUsd: 0 })).toBe(false);
  });

  it("still requires the needle in the payload and rejects blocked results", () => {
    expect(succeeded({ kind: "data", needle: "Other Thing" }, verified())).toBe(false);
    expect(succeeded(needleIntent, verified({ blocked: true }))).toBe(false);
    expect(succeeded(needleIntent, verified({ data: undefined }))).toBe(false);
  });

  it("acquire() stops at the text-verified rung and reports its via and confidence", async () => {
    let laterRan = false;
    const out = await acquire("https://x.test/p", needleIntent, {
      ladder: [
        { tier: 1, run: async () => verified() },
        { tier: 3, run: async () => { laterRan = true; return null; } },
      ],
    });
    expect(out.blocked).toBe(false);
    expect(out.via).toBe("text-verified");
    expect(out.confidence).toBe(0.6);
    expect(laterRan).toBe(false);
  });

  it("a structured win carries no confidence marker", async () => {
    const out = await acquire("https://x.test/p", needleIntent, {
      ladder: [{ tier: 1, run: async () => ({ via: "hydration", data: [{ name: "Acme Widget Pro" }], costUsd: 0 }) }],
    });
    expect(out.via).toBe("hydration");
    expect(out.confidence).toBeUndefined();
  });
});
