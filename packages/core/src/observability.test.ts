/**
 * @hypercrawl/core — observability.test.ts
 *
 * Covers the two pure transforms in observability.ts:
 *  - toAcquireRecord: flattens a ladder outcome, strips a leading "www." from the
 *    domain, maps blocked→success/blockReason, and falls back to "" on a bad URL.
 *  - rollup: aggregates a mixed batch (totals, success rate, both cost axes, and
 *    the byTier / byVia / blockReasons distributions) and handles the empty batch
 *    (0 success rate, empty maps) without dividing by zero.
 */
import { describe, expect, it } from "vitest";
import { rollup, toAcquireRecord, type AcquireRecord } from "./observability.js";
import type { AcquireOutcome } from "./acquire.js";

/** A successful outcome fixture (intent satisfied → not blocked). */
function success(over: Partial<AcquireOutcome> = {}): AcquireOutcome {
  return {
    data: { price: 9.99 },
    tier: 0,
    costUsd: 0,
    slotSeconds: 0,
    blocked: false,
    via: "hydration",
    attempts: [],
    ...over,
  };
}

/** A blocked outcome fixture (no rung satisfied the intent). */
function blocked(over: Partial<AcquireOutcome> = {}): AcquireOutcome {
  return {
    tier: 5,
    costUsd: 0.25,
    slotSeconds: 3,
    blocked: true,
    reason: "usd_budget_exhausted",
    via: "none",
    attempts: [],
    ...over,
  };
}

describe("toAcquireRecord", () => {
  it("flattens a success outcome and strips a leading www. from the domain", () => {
    const rec = toAcquireRecord(
      "https://www.example.com/products/42",
      success({ tier: 1, via: "api-replay", costUsd: 0, slotSeconds: 0 }),
    );
    expect(rec.url).toBe("https://www.example.com/products/42");
    expect(rec.domain).toBe("example.com");
    expect(rec.tier).toBe(1);
    expect(rec.via).toBe("api-replay");
    expect(rec.success).toBe(true);
    expect(rec.blockReason).toBeUndefined();
  });

  it("does not strip a non-leading www or a bare host without www", () => {
    expect(toAcquireRecord("https://example.com/x", success()).domain).toBe("example.com");
    // "wwwary.com" must NOT be truncated — only a leading "www." prefix is stripped.
    expect(toAcquireRecord("https://wwwary.com/x", success()).domain).toBe("wwwary.com");
  });

  it("does not mangle a site legitimately hosted at www.<tld> (review #5)", () => {
    // "www" is the second-level domain here, not a subdomain prefix — stripping it
    // to the bare TLD "com" would collide with every other .com site.
    expect(toAcquireRecord("https://www.com/x", success()).domain).toBe("www.com");
    // a normal www subdomain still folds to the registered domain
    expect(toAcquireRecord("https://www.shop.co.uk/x", success()).domain).toBe("shop.co.uk");
  });

  it("maps a blocked outcome to success=false and carries the block reason", () => {
    const rec = toAcquireRecord(
      "https://shop.test/item",
      blocked({ tier: 4, via: "none", reason: "no_rung_satisfied_intent", costUsd: 0.1, slotSeconds: 2 }),
    );
    expect(rec.success).toBe(false);
    expect(rec.blockReason).toBe("no_rung_satisfied_intent");
    expect(rec.tier).toBe(4);
    expect(rec.costUsd).toBe(0.1);
    expect(rec.slotSeconds).toBe(2);
  });

  it("falls back to an empty domain on an unparseable url", () => {
    const rec = toAcquireRecord("not a url", success());
    expect(rec.domain).toBe("");
    expect(rec.url).toBe("not a url");
  });
});

describe("rollup", () => {
  it("aggregates a mixed batch across totals, cost axes, and distributions", () => {
    const records: AcquireRecord[] = [
      toAcquireRecord("https://www.a.com/1", success({ tier: 0, via: "hydration", costUsd: 0, slotSeconds: 0 })),
      toAcquireRecord("https://b.com/2", success({ tier: 0, via: "hydration", costUsd: 0, slotSeconds: 0 })),
      toAcquireRecord("https://c.com/3", success({ tier: 2, via: "agent", costUsd: 0, slotSeconds: 4 })),
      toAcquireRecord("https://d.com/4", blocked({ tier: 5, via: "none", reason: "usd_budget_exhausted", costUsd: 0.5, slotSeconds: 1 })),
      toAcquireRecord("https://e.com/5", blocked({ tier: 5, via: "none", reason: "usd_budget_exhausted", costUsd: 0.5, slotSeconds: 1 })),
      toAcquireRecord("https://f.com/6", blocked({ tier: 4, via: "none", reason: "no_rung_satisfied_intent", costUsd: 0.25, slotSeconds: 2 })),
    ];

    const r = rollup(records);

    expect(r.total).toBe(6);
    expect(r.succeeded).toBe(3);
    expect(r.successRate).toBe(0.5);
    // 0 + 0 + 0 + 0.5 + 0.5 + 0.25
    expect(r.totalCostUsd).toBeCloseTo(1.25, 10);
    // 0 + 0 + 4 + 1 + 1 + 2
    expect(r.totalSlotSeconds).toBe(8);
    expect(r.byTier).toEqual({ 0: 2, 2: 1, 4: 1, 5: 2 });
    expect(r.byVia).toEqual({ hydration: 2, agent: 1, none: 3 });
    expect(r.blockReasons).toEqual({ usd_budget_exhausted: 2, no_rung_satisfied_intent: 1 });
  });

  it("counts block reasons only among the blocked records", () => {
    const records: AcquireRecord[] = [
      toAcquireRecord("https://ok.com/1", success({ via: "markdown" })),
      toAcquireRecord("https://no.com/2", blocked({ reason: "blocked" })),
    ];
    const r = rollup(records);
    expect(r.blockReasons).toEqual({ blocked: 1 });
  });

  it("handles the empty batch with a 0 success rate and empty maps", () => {
    const r = rollup([]);
    expect(r.total).toBe(0);
    expect(r.succeeded).toBe(0);
    expect(r.successRate).toBe(0);
    expect(r.totalCostUsd).toBe(0);
    expect(r.totalSlotSeconds).toBe(0);
    expect(r.byTier).toEqual({});
    expect(r.byVia).toEqual({});
    expect(r.blockReasons).toEqual({});
  });
});
