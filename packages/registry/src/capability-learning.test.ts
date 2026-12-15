/**
 * @hypercrawl/registry — capability-learning.test.ts
 *
 * The learning-loop half of capability memory, with no DB: artifact usability
 * (demotion, exact-path pinning, decay), the demote-on-first-failure rule, the
 * last-won tier, and the in-memory store (the no-DATABASE_URL backend).
 */
import { describe, it, expect } from "vitest";
import {
  applyVerification,
  InMemoryCapabilityMemory,
  lastWonTier,
  newArtifact,
  RECIPE_MISS_LIMIT,
  usableArtifacts,
  DEFAULT_START_RUNG_CONFIG,
  type TierStats,
} from "./capability.js";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

describe("learned artifacts (pure)", () => {
  it("newArtifact maps kind to its ladder tier and starts verified", () => {
    expect(newArtifact("api", {}, NOW)).toMatchObject({ tier: 1, lastVerifyOk: true, demoted: false, failures: 0 });
    expect(newArtifact("extractor", {}, NOW)).toMatchObject({ tier: 2 });
  });

  it("one failed verification demotes; a success refreshes", () => {
    const a = newArtifact("api", {}, NOW);
    const bad = applyVerification(a, false, NOW + 1);
    expect(bad).toMatchObject({ demoted: true, failures: 1, lastVerifyOk: false, lastVerifiedAt: NOW + 1 });
    const good = applyVerification(a, true, NOW + 2);
    expect(good).toMatchObject({ demoted: false, failures: 0, lastVerifyOk: true, lastVerifiedAt: NOW + 2 });
  });

  it("usableArtifacts drops demoted, other-path-pinned and decayed artifacts", () => {
    const ok = newArtifact("api", {}, NOW);
    const demoted = applyVerification(newArtifact("extractor", {}, NOW), false, NOW);
    const pinned = newArtifact("api", {}, NOW, { exactPath: "/p/1" });
    const old = newArtifact("extractor", {}, NOW - DEFAULT_START_RUNG_CONFIG.decayMs - DAY);
    expect(usableArtifacts([ok, demoted, pinned, old], "/p/2", NOW)).toEqual([ok]);
    expect(usableArtifacts([pinned], "/p/1", NOW)).toEqual([pinned]);
  });

  it("lastWonTier is the tier with the most recent success", () => {
    const s = (tier: number, lastSuccessMs: number | null): TierStats => ({
      tier, successCount: 1, attemptCount: 1, totalCostUsd: 0, lastOutcomeMs: NOW, lastSuccessMs,
    });
    expect(lastWonTier([s(3, NOW - 10), s(1, NOW), s(2, null)])).toBe(1);
    expect(lastWonTier([s(2, null)])).toBeNull();
  });
});

describe("InMemoryCapabilityMemory", () => {
  const now = () => new Date(NOW);

  it("records stats like the Postgres store (flakes ignored) and picks the start rung", async () => {
    const m = new InMemoryCapabilityMemory();
    for (let i = 0; i < 3; i++) await m.record("t", "shop.test", "/p/:id", 3, { kind: "success", costUsd: 0.04 }, { now });
    await m.record("t", "shop.test", "/p/:id", 1, { kind: "flake" }, { now });
    expect(await m.getStats("t", "shop.test", "/p/:id")).toMatchObject([{ tier: 3, successCount: 3, attemptCount: 3 }]);
    expect(await m.startRung("t", "shop.test", "/p/:id", {}, { now })).toBe(3);
    expect(await m.startRung("t", "shop.test", "/other", {}, { now })).toBe(0);
  });

  it("stores one artifact per kind, verifies and demotes it, isolated per tenant and template", async () => {
    const m = new InMemoryCapabilityMemory();
    await m.putArtifact("t", "shop.test", "/p/:id", newArtifact("api", { v: 1 }, NOW));
    await m.putArtifact("t", "shop.test", "/p/:id", newArtifact("api", { v: 2 }, NOW));
    await m.putArtifact("t", "shop.test", "/p/:id", newArtifact("extractor", { v: 3 }, NOW));
    expect((await m.getArtifacts("t", "shop.test", "/p/:id")).map((a) => a.payload)).toEqual([{ v: 2 }, { v: 3 }]);
    expect(await m.getArtifacts("u", "shop.test", "/p/:id")).toEqual([]);
    expect(await m.getArtifacts("t", "shop.test", "/q/:id")).toEqual([]);

    await m.verifyArtifact("t", "shop.test", "/p/:id", "api", false, { now });
    const entry = await m.getEntry("t", "shop.test", "/p/:id");
    expect(entry.artifacts.find((a) => a.kind === "api")).toMatchObject({ demoted: true, lastVerifyOk: false });
    expect(usableArtifacts(entry.artifacts, "/p/9", NOW).map((a) => a.kind)).toEqual(["extractor"]);
    // verifying a kind that was never learned is a no-op
    await m.verifyArtifact("t", "none.test", "/", "api", true, { now });
  });
});

describe("read recipes (P7.2)", () => {
  const now = () => new Date(NOW);

  it("a recipe artifact lives on tier 0 (no ladder rung) and round-trips beside api/extractor", async () => {
    expect(newArtifact("recipe", { v: 1 }, NOW)).toMatchObject({ kind: "recipe", tier: 0, demoted: false });
    const m = new InMemoryCapabilityMemory();
    await m.putArtifact("t", "shop.test", "/products/:slug", newArtifact("api", { a: 1 }, NOW));
    await m.putArtifact("t", "shop.test", "/products/:slug", newArtifact("recipe", { r: 1 }, NOW));
    const kinds = (await m.getArtifacts("t", "shop.test", "/products/:slug")).map((a) => a.kind).sort();
    expect(kinds).toEqual(["api", "recipe"]);
    // A recipe is demoted after RECIPE_MISS_LIMIT consecutive misses, not one (review: thrash).
    await m.verifyArtifact("t", "shop.test", "/products/:slug", "recipe", false, { now });
    let all = await m.getArtifacts("t", "shop.test", "/products/:slug");
    expect(all.find((a) => a.kind === "recipe")).toMatchObject({ demoted: false, failures: 1 });
    await m.verifyArtifact("t", "shop.test", "/products/:slug", "recipe", false, { now });
    all = await m.getArtifacts("t", "shop.test", "/products/:slug");
    expect(all.find((a) => a.kind === "recipe")).toMatchObject({ demoted: true, failures: 2 });
    expect(all.find((a) => a.kind === "api")).toMatchObject({ demoted: false });
  });

  it("a recipe tolerates one miss between successes; an extractor/replay still demotes on the first", () => {
    expect(RECIPE_MISS_LIMIT).toBe(2);
    const r = newArtifact("recipe", {}, NOW);
    const miss = applyVerification(r, false, NOW + 1);
    expect(miss).toMatchObject({ demoted: false, failures: 1, lastVerifyOk: false });
    // A success on the next sibling clears the miss: alternating page kinds never demote it.
    const hit = applyVerification(miss, true, NOW + 2);
    expect(hit).toMatchObject({ demoted: false, failures: 0 });
    expect(applyVerification(applyVerification(hit, false, NOW + 3), false, NOW + 4)).toMatchObject({ demoted: true, failures: 2 });
    expect(applyVerification(newArtifact("api", {}, NOW), false, NOW + 1)).toMatchObject({ demoted: true });
    expect(applyVerification(newArtifact("extractor", {}, NOW), false, NOW + 1)).toMatchObject({ demoted: true });
  });

  it("pageTypes lists the path templates known for a host (sibling evidence for templating)", async () => {
    const m = new InMemoryCapabilityMemory();
    await m.record("t", "shop.test", "/products/:slug", 1, { kind: "success", costUsd: 0 }, { now });
    await m.putArtifact("t", "shop.test", "/c/:id", newArtifact("recipe", {}, NOW));
    await m.record("t", "other.test", "/x/:slug", 1, { kind: "success", costUsd: 0 }, { now });
    await m.record("u", "shop.test", "/secret/:slug", 1, { kind: "success", costUsd: 0 }, { now });
    expect((await m.pageTypes("t", "shop.test")).sort()).toEqual(["/c/:id", "/products/:slug"]);
  });
});
