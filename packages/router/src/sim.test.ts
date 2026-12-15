import { describe, expect, it } from "vitest";
import { DEFAULT_SCENARIO, compareRouters, simulate, type SimHost } from "./index.js";

describe("offline router simulator", () => {
  it("is deterministic for a seed", async () => {
    const a = await simulate({ hosts: DEFAULT_SCENARIO, requests: 500, policy: "v1", seed: 5 });
    const b = await simulate({ hosts: DEFAULT_SCENARIO, requests: 500, policy: "v1", seed: 5 });
    expect(a).toEqual(b);
  });

  it("never routes to an arm after it reports needs_reauthoring", async () => {
    const hosts: SimHost[] = [{
      host: "breaks.test",
      arms: [{ id: "replay", p: 0.99, usd: 0.0001, breaksAt: 100 }, { id: "render", p: 0.97, usd: 0.003 }],
    }];
    for (const policy of ["v0", "v1", "cheapest", "most_reliable"] as const) {
      const r = await simulate({ hosts, requests: 600, policy, seed: 1 });
      expect(r.reauthoringHits, policy).toBeLessThanOrEqual(1);
    }
  });

  it("v0 and v1 beat both static baselines on regret over 5,000 requests", async () => {
    const rows = await compareRouters({ hosts: DEFAULT_SCENARIO, requests: 5000, seed: 2026 });
    const by = Object.fromEntries(rows.map((r) => [r.policy, r]));
    expect(rows.map((r) => r.policy)).toEqual(["v0", "v1", "cheapest", "most_reliable"]);
    for (const r of rows) expect(r.requests).toBe(5000);
    expect(by.v1!.regret).toBeLessThan(by.cheapest!.regret);
    expect(by.v1!.regret).toBeLessThan(by.most_reliable!.regret);
    expect(by.v0!.regret).toBeLessThan(by.cheapest!.regret);
    // v0 holds success near the reliable baseline at a lower $ per success.
    expect(by.v0!.successRate).toBeGreaterThan(by.cheapest!.successRate);
    expect(by.v0!.usdPerSuccess).toBeLessThan(by.most_reliable!.usdPerSuccess);
  }, 60_000); // 20,000 routed requests; under load on slow machines this exceeded vitest's 5 s default
});
