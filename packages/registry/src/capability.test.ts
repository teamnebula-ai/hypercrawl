/**
 * @hypercrawl/registry — capability.test.ts
 *
 * Two suites:
 *   - PURE: pickStartRung / coldStartRung — the F3 correctness (cheapest rung
 *     above threshold, decay, emergent demotion, cold-start). No DB, always runs.
 *   - STORE: CapabilityMemory against an ephemeral Postgres — record/increment,
 *     the flake no-op, startRung composition, tenant isolation. Gated on a
 *     container runtime (skips cleanly where Docker is absent), like store.test.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  pickStartRung,
  coldStartRung,
  CapabilityMemory,
  newArtifact,
  DEFAULT_START_RUNG_CONFIG,
  type TierStats,
} from "./capability.js";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

const RUN = hasContainerRuntime();
const NOW = 1_700_000_000_000; // fixed epoch ms

function stat(over: Partial<TierStats> & { tier: number }): TierStats {
  return {
    successCount: 0,
    attemptCount: 0,
    totalCostUsd: 0,
    lastOutcomeMs: NOW,
    lastSuccessMs: null,
    ...over,
  };
}

describe("pickStartRung (F3: cheapest above threshold, not last-succeeded)", () => {
  it("picks the cheapest rung whose success-rate clears the threshold", () => {
    const stats = [
      stat({ tier: 0, successCount: 1, attemptCount: 5 }), // 0.2 — below
      stat({ tier: 2, successCount: 4, attemptCount: 5 }), // 0.8 — above
      stat({ tier: 3, successCount: 5, attemptCount: 5 }), // 1.0 — above but costlier
    ];
    expect(pickStartRung(stats, NOW)).toBe(2);
  });

  it("does NOT pick the last-succeeded costlier rung when a cheaper one qualifies", () => {
    const stats = [
      stat({ tier: 1, successCount: 8, attemptCount: 10 }), // 0.8, cheaper
      stat({ tier: 5, successCount: 3, attemptCount: 3, lastSuccessMs: NOW }), // 1.0, most recent success
    ];
    expect(pickStartRung(stats, NOW)).toBe(1);
  });

  it("ignores rungs with too few attempts", () => {
    // 2/2 = 1.0 but below minAttempts (3) → not trusted
    expect(pickStartRung([stat({ tier: 0, successCount: 2, attemptCount: 2 })], NOW)).toBeNull();
  });

  it("ignores stale rungs (decay), so a changed site re-earns from cheaper up", () => {
    const stale = stat({
      tier: 0,
      successCount: 9,
      attemptCount: 10,
      lastOutcomeMs: NOW - 40 * 24 * 60 * 60 * 1000, // 40d > 30d decay
    });
    expect(pickStartRung([stale], NOW)).toBeNull();
  });

  it("demotes emergently: repeated real failures drop a rung below the threshold", () => {
    const stats = [
      stat({ tier: 0, successCount: 2, attemptCount: 10 }), // 0.2 — was good, failures sank it
      stat({ tier: 3, successCount: 8, attemptCount: 10 }), // 0.8 — becomes the start
    ];
    expect(pickStartRung(stats, NOW)).toBe(3);
  });

  it("returns null when nothing qualifies", () => {
    expect(pickStartRung([], NOW)).toBeNull();
  });

  it("respects a custom config", () => {
    const stats = [stat({ tier: 0, successCount: 3, attemptCount: 5 })]; // 0.6
    expect(
      pickStartRung(stats, NOW, { successThreshold: 0.7, minAttempts: 1, decayMs: 1e13 }),
    ).toBeNull();
    expect(
      pickStartRung(stats, NOW, { successThreshold: 0.5, minAttempts: 1, decayMs: 1e13 }),
    ).toBe(0);
  });

  it("exposes sane defaults", () => {
    expect(DEFAULT_START_RUNG_CONFIG.successThreshold).toBeGreaterThan(0);
    expect(DEFAULT_START_RUNG_CONFIG.minAttempts).toBeGreaterThanOrEqual(1);
  });
});

describe("coldStartRung", () => {
  it("specialist → 6, registry tool → 2, else 0 (specialist wins ties)", () => {
    expect(coldStartRung({ hasSpecialist: true })).toBe(6);
    expect(coldStartRung({ hasRegistryTool: true })).toBe(2);
    expect(coldStartRung({ hasSpecialist: true, hasRegistryTool: true })).toBe(6);
    expect(coldStartRung({})).toBe(0);
  });
});

describe.skipIf(!RUN)("CapabilityMemory (Postgres)", () => {
  let env: RegistryTestEnv;
  let mem: CapabilityMemory;
  const now = () => new Date("2026-07-03T00:00:00.000Z");

  beforeAll(async () => {
    env = await startRegistryTestDb(["local", "other"]);
    mem = new CapabilityMemory(env.db);
  }, 120_000);

  afterAll(async () => {
    await stopRegistryTestDb(env);
  });

  it("record inserts then increments the same (tenant,domain,pageType,tier) row", async () => {
    await mem.record("local", "shop.test", "product", 2, { kind: "success", costUsd: 0.01 }, { now });
    await mem.record("local", "shop.test", "product", 2, { kind: "failure", costUsd: 0.02 }, { now });
    const stats = await mem.getStats("local", "shop.test", "product");
    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({ tier: 2, successCount: 1, attemptCount: 2 });
    expect(stats[0]!.totalCostUsd).toBeCloseTo(0.03, 5);
    expect(stats[0]!.lastSuccessMs).not.toBeNull(); // the success set it, the later failure kept it
  });

  it("a flake is a no-op (F3 flake rule) — no row, no demotion", async () => {
    await mem.record("local", "flake.test", "", 3, { kind: "flake" });
    expect(await mem.getStats("local", "flake.test", "")).toHaveLength(0);
  });

  it("startRung uses memory when a rung qualifies, else the cold-start heuristic", async () => {
    for (let i = 0; i < 4; i++) {
      await mem.record("local", "known.test", "", 1, { kind: "success", costUsd: 0 }, { now });
    }
    expect(await mem.startRung("local", "known.test", "", {}, { now })).toBe(1);
    // unknown domain → cold start heuristic
    expect(await mem.startRung("local", "unknown.test", "", { hasRegistryTool: true }, { now })).toBe(2);
    expect(await mem.startRung("local", "unknown2.test", "", {}, { now })).toBe(0);
  });

  it("tenant isolation: tenant A's stats are invisible to tenant B", async () => {
    await mem.record("local", "iso.test", "", 2, { kind: "success", costUsd: 0 }, { now });
    expect(await mem.getStats("other", "iso.test", "")).toHaveLength(0);
  });
  it("stores, verifies and demotes learned artifacts per path template", async () => {
    const tmpl = "/p/:id";
    await mem.putArtifact("local", "learn.test", tmpl, newArtifact("api", { request: { url: "https://learn.test/api/{{p0}}" } }, NOW));
    // Storing an artifact must not count as an attempt.
    expect((await mem.getStats("local", "learn.test", tmpl))[0]).toMatchObject({ tier: 1, attemptCount: 0 });
    expect(await mem.getArtifacts("local", "learn.test", tmpl)).toMatchObject([{ kind: "api", demoted: false }]);
    expect(await mem.getArtifacts("other", "learn.test", tmpl)).toHaveLength(0);
    await mem.verifyArtifact("local", "learn.test", tmpl, "api", false, { now });
    expect(await mem.getArtifacts("local", "learn.test", tmpl)).toMatchObject([{ kind: "api", demoted: true, failures: 1, lastVerifyOk: false }]);
  });

  it("stores a read recipe on tier 0 without counting an attempt, and lists the host's path templates", async () => {
    await mem.putArtifact("local", "recipe.test", "/products/:slug", newArtifact("recipe", { v: 1 }, NOW));
    await mem.record("local", "recipe.test", "/c/:id", 1, { kind: "success", costUsd: 0 }, { now });
    expect(await mem.getArtifacts("local", "recipe.test", "/products/:slug")).toMatchObject([{ kind: "recipe", tier: 0 }]);
    expect((await mem.getStats("local", "recipe.test", "/products/:slug"))[0]).toMatchObject({ tier: 0, attemptCount: 0 });
    expect((await mem.pageTypes("local", "recipe.test")).sort()).toEqual(["/c/:id", "/products/:slug"]);
    expect(await mem.pageTypes("other", "recipe.test")).toEqual([]);
  });
});

/**
 * The PRODUCTION path: a CapabilityMemory constructed WITHOUT a client runs every
 * call through inTenant (withTenantContext as hypercrawl_app), so FORCE RLS on
 * capability_memory confines it — through the real restricted runtime login.
 */
describe.skipIf(!RUN)("CapabilityMemory (default client: inTenant, RLS-bound)", () => {
  let rt: RuntimeTestEnv | undefined;
  const now = () => new Date("2026-07-03T00:00:00.000Z");

  beforeAll(async () => {
    rt = await startRuntimeTestDb(["A", "B"]);
  }, 240_000);
  afterAll(async () => {
    await stopRuntimeTestDb(rt);
  });

  it("round-trips stats and artifacts as the app role, and B never sees A's rows", async () => {
    const mem = new CapabilityMemory();
    const tmpl = "/p/:id";
    await mem.record("A", "rls.test", tmpl, 1, { kind: "success", costUsd: 0.01 }, { now });
    await mem.putArtifact("A", "rls.test", tmpl, newArtifact("api", { request: { url: "https://rls.test/api/{{p0}}" } }, NOW));
    expect(await mem.getStats("A", "rls.test", tmpl)).toMatchObject([{ tier: 1, successCount: 1, attemptCount: 1 }]);
    expect(await mem.getArtifacts("A", "rls.test", tmpl)).toMatchObject([{ kind: "api", demoted: false }]);
    expect(await mem.getStats("B", "rls.test", tmpl)).toHaveLength(0);
    expect(await mem.getArtifacts("B", "rls.test", tmpl)).toHaveLength(0);
    // B's verify cannot demote A's artifact.
    await mem.verifyArtifact("B", "rls.test", tmpl, "api", false, { now });
    expect((await mem.getArtifacts("A", "rls.test", tmpl))[0]!.demoted).toBe(false);
    await mem.verifyArtifact("A", "rls.test", tmpl, "api", false, { now });
    const entry = await mem.getEntry("A", "rls.test", tmpl);
    expect(entry.artifacts[0]).toMatchObject({ demoted: true, failures: 1 });
    expect(entry.wonTier).toBe(1);
    // Same key in B is a separate row (tenant is part of the identity).
    await mem.record("B", "rls.test", tmpl, 1, { kind: "failure", costUsd: 0 }, { now });
    expect(await mem.getStats("A", "rls.test", tmpl)).toMatchObject([{ successCount: 1, attemptCount: 1 }]);
    expect(await mem.startRung("B", "rls.test", tmpl, {}, { now })).toBe(0);
  });

  it("round-trips an artifact's identity relations through Postgres", async () => {
    const mem = new CapabilityMemory();
    const identity = [{ field: "id", anchor: { kind: "urlVar", index: 0 }, match: "exact" }];
    await mem.putArtifact("A", "ident.test", "/p/:id", newArtifact("api", { request: { url: "u" } }, NOW, { identity }));
    expect((await mem.getArtifacts("A", "ident.test", "/p/:id"))[0]!.identity).toEqual(identity);
    await mem.verifyArtifact("A", "ident.test", "/p/:id", "api", true, { now });
    expect((await mem.getArtifacts("A", "ident.test", "/p/:id"))[0]!.identity).toEqual(identity);
  });

  it("fails closed without a tenant", async () => {
    await expect(new CapabilityMemory().getStats("", "x.test", "/")).rejects.toThrow(/tenantId/);
  });
});
