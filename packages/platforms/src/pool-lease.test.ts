/** Leasing policy (pure) and the in-memory lease implementation. */
import { describe, it, expect } from "vitest";
import {
  MemoryAccountLeases, applyHealthEvent, blockCooldownMs, budgetRetryAfterMs, isLeasable, leaseBudgetFor,
  leasePolicyFrom, selectLeasable, spendBudget, HOUR_MS, DAY_MS, DEFAULT_BLOCK_COOLDOWN_BASE_MS,
  DEFAULT_BLOCK_COOLDOWN_MAX_MS, type LeaseRequest, type PoolAccount, type AccountLease,
} from "./pool.js";

const NOW = 10 * DAY_MS + 5 * HOUR_MS + 1234;
const UNLIMITED = { perHour: 0, perDay: 0 };
const acct = (o: Partial<PoolAccount> & { id: string }): PoolAccount => ({
  platform: "instagram", label: o.id, health: "healthy", banCount: 0, ...o,
});
const req = (o: Partial<LeaseRequest> = {}): LeaseRequest => ({
  tenantId: "t", platform: "instagram", purpose: "capture", holder: "h", ttlMs: 60_000, now: NOW, budget: UNLIMITED, ...o,
});

describe("cooldown policy", () => {
  it("doubles per consecutive block and caps", () => {
    expect(blockCooldownMs(0)).toBe(DEFAULT_BLOCK_COOLDOWN_BASE_MS);
    expect(blockCooldownMs(1)).toBe(2 * DEFAULT_BLOCK_COOLDOWN_BASE_MS);
    expect(blockCooldownMs(3)).toBe(8 * DEFAULT_BLOCK_COOLDOWN_BASE_MS);
    expect(blockCooldownMs(50)).toBe(DEFAULT_BLOCK_COOLDOWN_MAX_MS);
    expect(blockCooldownMs(2, 1000, 3000)).toBe(3000);
  });

  it("block cools for base*2^strikes and records a strike; ok resets; login needs re-auth", () => {
    const a = acct({ id: "a" });
    const b = applyHealthEvent(a, 2, "block", NOW, { baseMs: 1000, maxMs: 60_000 }, "structural:cf");
    expect(b.account).toMatchObject({ health: "cooling", cooldownUntil: NOW + 4000 });
    expect(b.outcome).toEqual({ strikes: 3, lastBlockReason: "structural:cf" });
    expect(applyHealthEvent(b.account, 3, "ok", NOW).outcome).toEqual({ strikes: 0, reauthRequired: false, lastBlockReason: null });
    expect(applyHealthEvent(a, 0, "login", NOW).account.health).toBe("unverified");
    expect(applyHealthEvent(a, 0, "login", NOW).outcome.reauthRequired).toBe(true);
    expect(applyHealthEvent(a, 0, "ban", NOW).account).toMatchObject({ health: "banned", banCount: 1 });
  });

  it("a block never shortens a longer cooldown already in force", () => {
    const a = acct({ id: "a", health: "cooling", cooldownUntil: NOW + DAY_MS });
    expect(applyHealthEvent(a, 0, "block", NOW, { baseMs: 1000, maxMs: 60_000 }).account.cooldownUntil).toBe(NOW + DAY_MS);
  });
});

describe("budgets", () => {
  it("spends per fixed UTC hour/day window and reports when a unit frees", () => {
    let s = {};
    for (let i = 0; i < 3; i++) s = spendBudget(s, NOW);
    const budget = { perHour: 3, perDay: 10 };
    expect(budgetRetryAfterMs(s, NOW, budget)).toBe(HOUR_MS - (NOW % HOUR_MS));
    expect(budgetRetryAfterMs(s, NOW + HOUR_MS, budget)).toBe(0); // next hour
    expect(budgetRetryAfterMs(s, NOW, { perHour: 0, perDay: 3 })).toBe(DAY_MS - (NOW % DAY_MS));
    expect(budgetRetryAfterMs(s, NOW, UNLIMITED)).toBe(0);
  });

  it("reads budgets from env, reusing the Instagram daily ceiling", () => {
    expect(leaseBudgetFor("x", {})).toEqual({ perHour: 60, perDay: 500 });
    expect(leaseBudgetFor("x", { HYPERCRAWL_ACCOUNT_HOURLY_BUDGET: "5", HYPERCRAWL_ACCOUNT_DAILY_BUDGET: "0" })).toEqual({ perHour: 5, perDay: 0 });
    expect(leaseBudgetFor("instagram", {})).toEqual({ perHour: 60, perDay: 1000 });
    expect(leaseBudgetFor("instagram", { HYPERCRAWL_INSTAGRAM_DAILY_CEILING: "40" }).perDay).toBe(40);
    expect(leaseBudgetFor("x", { HYPERCRAWL_ACCOUNT_HOURLY_BUDGET: "nope" }).perHour).toBe(60);
  });

  it("reads TTL and cooldown policy from env", () => {
    expect(leasePolicyFrom({})).toEqual({ ttlMs: 120_000, cooldown: { baseMs: DEFAULT_BLOCK_COOLDOWN_BASE_MS, maxMs: DEFAULT_BLOCK_COOLDOWN_MAX_MS } });
    expect(leasePolicyFrom({ HYPERCRAWL_ACCOUNT_LEASE_TTL_MS: "30000", HYPERCRAWL_ACCOUNT_COOLDOWN_BASE_MS: "2000", HYPERCRAWL_ACCOUNT_COOLDOWN_MAX_MS: "1000" }))
      .toEqual({ ttlMs: 30_000, cooldown: { baseMs: 2000, maxMs: 2000 } });
  });
});

describe("selection", () => {
  it("skips leased, re-auth, cooling and over-budget accounts; LRU by last hand-out", () => {
    const pool = [
      acct({ id: "held", lastOkAt: 1 }),
      acct({ id: "reauth", lastOkAt: 1 }),
      acct({ id: "cooling", health: "cooling", cooldownUntil: NOW + 1 }),
      acct({ id: "recent", lastOkAt: 1 }),
      acct({ id: "older", lastOkAt: 5 }),
    ].map((a) => ({
      ...a,
      ...(a.id === "held" ? { leaseExpiresAt: NOW + 1 } : {}),
      ...(a.id === "reauth" ? { reauthRequired: true } : {}),
      ...(a.id === "recent" ? { lastLeasedAt: NOW - 10 } : {}),
    }));
    expect(selectLeasable(pool, "instagram", NOW, UNLIMITED)?.id).toBe("older");
    expect(isLeasable({ ...pool[0]!, leaseExpiresAt: NOW }, NOW, UNLIMITED)).toBe(true); // expired lease = free
  });
});

describe("MemoryAccountLeases", () => {
  const pool = [acct({ id: "a" }), acct({ id: "b" }), acct({ id: "c" })];

  it("contention: 20 workers x 3 accounts x 50 rounds, zero double-use", async () => {
    const leases = new MemoryAccountLeases();
    const inUse = new Set<string>();
    let doubleUse = 0, acquired = 0;
    const worker = async () => {
      for (let i = 0; i < 50; i++) {
        const got = await leases.acquireLease(req({ now: Date.now() }), pool);
        if (!got.ok) { await new Promise((r) => setTimeout(r, 0)); continue; }
        if (inUse.has(got.lease.accountId)) doubleUse++;
        inUse.add(got.lease.accountId);
        acquired++;
        await new Promise((r) => setTimeout(r, Math.random() * 2));
        inUse.delete(got.lease.accountId);
        await leases.releaseLease(got.lease, {}, Date.now());
      }
    };
    await Promise.all(Array.from({ length: 20 }, worker));
    expect(doubleUse).toBe(0);
    expect(acquired).toBeGreaterThan(0);
  });

  it("TTL expiry reclaims a crashed holder; heartbeat and release are fenced", async () => {
    const leases = new MemoryAccountLeases();
    const one = [acct({ id: "a" })];
    const first = await leases.acquireLease(req({ ttlMs: 1000 }), one);
    expect(first.ok).toBe(true);
    expect((await leases.acquireLease(req({ now: NOW + 999 }), one)).ok).toBe(false);
    const second = await leases.acquireLease(req({ now: NOW + 1000 }), one);
    expect(second.ok).toBe(true);
    const stale = (first as { lease: AccountLease }).lease;
    expect(await leases.heartbeatLease(stale, 1000, NOW + 1001)).toBe(false);
    await leases.releaseLease(stale, {}, NOW + 1002);
    expect((await leases.acquireLease(req({ now: NOW + 1003 }), one)).ok).toBe(false);
  });

  it("a named account reports busy / budget with a retry-after, and a refund returns the unit", async () => {
    const leases = new MemoryAccountLeases();
    const budget = { perHour: 1, perDay: 0 };
    const got = await leases.acquireLease(req({ accountId: "x", budget }));
    if (!got.ok) throw new Error("lease");
    expect(await leases.acquireLease(req({ accountId: "x", budget, now: NOW + 10 }))).toEqual({ ok: false, reason: "busy", retryAfterMs: 59_990 });
    await leases.releaseLease(got.lease, {}, NOW + 20);
    expect(await leases.acquireLease(req({ accountId: "x", budget, now: NOW + 30 }))).toMatchObject({ ok: false, reason: "budget" });
    const other = await leases.acquireLease(req({ accountId: "y", budget }));
    if (!other.ok) throw new Error("lease");
    await leases.releaseLease(other.lease, { refund: true }, NOW);
    expect((await leases.acquireLease(req({ accountId: "y", budget, now: NOW + 1 }))).ok).toBe(true);
  });

  it("carries strikes and re-auth across leases, and keeps dedicated accounts out of the pool", async () => {
    const leases = new MemoryAccountLeases();
    const got = await leases.acquireLease(req(), [acct({ id: "a" })]);
    if (!got.ok) throw new Error("lease");
    await leases.releaseLease(got.lease, { strikes: 2 }, NOW);
    const again = await leases.acquireLease(req({ now: NOW + 1 }), [acct({ id: "a" })]);
    expect(again.ok && again.lease.strikes).toBe(2);
    if (again.ok) await leases.releaseLease(again.lease, { reauthRequired: true }, NOW);
    expect((await leases.acquireLease(req({ now: NOW + 2 }), [acct({ id: "a" })])).ok).toBe(false);
    leases.clearReauth("t", "a");
    expect((await leases.acquireLease(req({ now: NOW + 3 }), [acct({ id: "a" })])).ok).toBe(true);
    const dedicated = { ...acct({ id: "d" }), dedicated: true as const };
    expect((await leases.acquireLease(req({ now: NOW + 4 }), [dedicated])).ok).toBe(false);
  });
});
