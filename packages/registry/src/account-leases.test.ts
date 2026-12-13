/**
 * Postgres account leases through the real restricted runtime login (RLS-bound
 * app role via withTenantContext): contention with zero double-use, TTL expiry
 * reclaims a crashed holder, heartbeat/release are fenced by lease id, cooling
 * and re-auth accounts are never leased, budgets run out, and tenant B can
 * never lease tenant A's account. Runs only where a container runtime exists.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AccountStore } from "./accounts.js";
import { OrgAccountStore } from "./org-accounts.js";
import type { AccountLease, LeaseRequest } from "./account-leases.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

const RUN = hasContainerRuntime();
let env: RuntimeTestEnv | undefined;
const UNLIMITED = { perHour: 0, perDay: 0 };
const STATE = { cookies: [{ name: "sessionid", value: "s" }], origins: [] };

function req(over: Partial<LeaseRequest> = {}): LeaseRequest {
  return {
    tenantId: "A", platform: "instagram", purpose: "capture", holder: "test", ttlMs: 60_000,
    now: Date.now(), budget: UNLIMITED, ...over,
  };
}

/** Fresh pool of `n` healthy accounts for `platform` in tenant `t` (store runs under RLS). */
async function seed(store: AccountStore, t: string, platform: string, n: number): Promise<string[]> {
  for (let i = 0; i < n; i++) {
    await store.put({ tenantId: t, platform, label: `${platform}-${i}`, storageState: STATE as never, health: "healthy" });
  }
  return (await store.listMeta(t, platform)).map((m) => m.id).sort();
}

if (RUN) {
  beforeAll(async () => {
    process.env.SESSION_ENC_KEY ??= Buffer.alloc(32, 7).toString("base64");
    env = await startRuntimeTestDb(["A", "B"]);
  }, 240_000);
  afterAll(async () => stopRuntimeTestDb(env));
}

describe.skipIf(!RUN)("AccountLeaseStore (Postgres, app role under RLS)", () => {
  // No injected client: every call runs inside withTenantContext as hypercrawl_app.
  const store = new AccountStore();
  let n = 0;
  let platform = "";
  beforeEach(() => { platform = `p${++n}`; });

  it("contention: 20 workers x 3 accounts x 40 rounds never double-use an account", async () => {
    const ids = await seed(store, "A", platform, 3);
    const inUse = new Set<string>();
    let doubleUse = 0;
    let acquired = 0;
    let refused = 0;
    const perAccount = new Map<string, number>();
    const worker = async () => {
      for (let round = 0; round < 40; round++) {
        const got = await store.acquireLease(req({ platform, now: Date.now() }));
        if (!got.ok) { refused++; await new Promise((r) => setTimeout(r, Math.random() * 5)); continue; }
        const id = got.lease.accountId;
        if (inUse.has(id)) doubleUse++;
        inUse.add(id);
        acquired++;
        perAccount.set(id, (perAccount.get(id) ?? 0) + 1);
        await new Promise((r) => setTimeout(r, 2 + Math.random() * 8));
        inUse.delete(id);
        await store.releaseLease(got.lease, { strikes: 0 }, Date.now());
      }
    };
    await Promise.all(Array.from({ length: 20 }, worker));
    console.info(`[lease contention] acquired=${acquired} refused=${refused} doubleUse=${doubleUse} perAccount=${JSON.stringify([...perAccount.values()])}`);
    expect(doubleUse).toBe(0);
    expect(acquired + refused).toBe(800);
    expect(acquired).toBeGreaterThan(90);
    // Every account served traffic (LRU spreads the load).
    expect([...perAccount.keys()].sort()).toEqual(ids);
    // Everything was released.
    expect((await store.listMeta("A", platform)).every((m) => m.leaseExpiresAt === undefined)).toBe(true);
  }, 120_000);

  it("a held account is not handed out again; LRU picks the other one", async () => {
    const ids = await seed(store, "A", platform, 2);
    const now = Date.now();
    const a = await store.acquireLease(req({ platform, now }));
    const b = await store.acquireLease(req({ platform, now }));
    const c = await store.acquireLease(req({ platform, now }));
    expect(a.ok && b.ok).toBe(true);
    expect([(a as { lease: AccountLease }).lease.accountId, (b as { lease: AccountLease }).lease.accountId].sort()).toEqual(ids);
    expect(c).toEqual({ ok: false, reason: "none_available" });
    // Listings show who holds what (read-only).
    const metas = await store.listAllMeta("A");
    const held = metas.filter((m) => m.platform === platform);
    expect(held.every((m) => m.leaseExpiresAt === now + 60_000 && m.leasePurpose === "capture")).toBe(true);
  });

  it("TTL expiry reclaims a crashed holder; the stale holder can neither heartbeat nor release", async () => {
    await seed(store, "A", platform, 1);
    const t0 = Date.now();
    const crashed = await store.acquireLease(req({ platform, now: t0, ttlMs: 10_000 }));
    expect(crashed.ok).toBe(true);
    expect((await store.acquireLease(req({ platform, now: t0 + 9_000 }))).ok).toBe(false);
    const next = await store.acquireLease(req({ platform, now: t0 + 10_001 }));
    expect(next.ok).toBe(true);
    const stale = (crashed as { lease: AccountLease }).lease;
    const live = (next as { lease: AccountLease }).lease;
    expect(live.leaseId).not.toBe(stale.leaseId);
    expect(await store.heartbeatLease(stale, 10_000, t0 + 10_002)).toBe(false);
    await store.releaseLease(stale, {}, t0 + 10_003);
    // The live lease survived the stale release and still heartbeats.
    expect(await store.heartbeatLease(live, 10_000, t0 + 10_004)).toBe(true);
    expect((await store.acquireLease(req({ platform, now: t0 + 15_000 }))).ok).toBe(false);
  });

  it("a cooling (post-block) account is never leased until its cooldown passes", async () => {
    const [id] = await seed(store, "A", platform, 1);
    const now = Date.now();
    await store.markHealth("A", id!, { health: "cooling", cooldownUntil: now + 60_000 });
    expect(await store.acquireLease(req({ platform, now }))).toEqual({ ok: false, reason: "none_available" });
    expect(await store.acquireLease(req({ platform, now: now + 59_999 }))).toEqual({ ok: false, reason: "none_available" });
    expect((await store.acquireLease(req({ platform, now: now + 60_000 }))).ok).toBe(true);
  });

  it("an account needing re-auth is out of the pool until a new login is saved", async () => {
    await seed(store, "A", platform, 1);
    const now = Date.now();
    const got = await store.acquireLease(req({ platform, now }));
    if (!got.ok) throw new Error("expected a lease");
    await store.releaseLease(got.lease, { reauthRequired: true, lastBlockReason: "login-wall" }, now);
    expect((await store.listMeta("A", platform))[0]).toMatchObject({ reauthRequired: true });
    expect((await store.acquireLease(req({ platform, now: now + 1 }))).ok).toBe(false);
    await store.put({ tenantId: "A", platform, label: `${platform}-0`, storageState: STATE as never, health: "healthy" });
    expect((await store.acquireLease(req({ platform, now: now + 2 }))).ok).toBe(true);
  });

  it("budget exhaustion: hourly then daily, with a retry-after for one named account", async () => {
    const [id] = await seed(store, "A", platform, 1);
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const budget = { perHour: 2, perDay: 3 };
    const use = async (now: number) => {
      const got = await store.acquireLease(req({ platform, now, budget }));
      if (got.ok) await store.releaseLease(got.lease, {}, now);
      return got;
    };
    expect((await use(hour + 1)).ok).toBe(true);
    expect((await use(hour + 2)).ok).toBe(true);
    expect(await use(hour + 3)).toEqual({ ok: false, reason: "none_available" });
    const named = await store.acquireLease(req({ platform, now: hour + 4, budget, accountId: id! }));
    expect(named).toEqual({ ok: false, reason: "budget", retryAfterMs: 3_600_000 - 4 });
    // The next hour has budget again until the day's 3 run out (unless the hour rolled the day).
    const nextHour = hour + 3_600_000 + 1;
    const sameDay = Math.floor(nextHour / 86_400_000) === Math.floor(hour / 86_400_000);
    expect((await use(nextHour)).ok).toBe(true);
    if (sameDay) expect((await use(nextHour + 1)).ok).toBe(false);
  });

  it("a refunded (unused) lease gives its budget unit back", async () => {
    await seed(store, "A", platform, 1);
    const now = Date.now();
    const budget = { perHour: 1, perDay: 0 };
    const got = await store.acquireLease(req({ platform, now, budget }));
    if (!got.ok) throw new Error("expected a lease");
    await store.releaseLease(got.lease, { refund: true }, now);
    expect((await store.acquireLease(req({ platform, now: now + 1, budget }))).ok).toBe(true);
  });

  it("tenant B can never lease or see tenant A's account", async () => {
    const [id] = await seed(store, "A", platform, 1);
    expect(await store.acquireLease(req({ tenantId: "B", platform }))).toEqual({ ok: false, reason: "none_available" });
    expect(await store.acquireLease(req({ tenantId: "B", platform, accountId: id! }))).toEqual({ ok: false, reason: "not_found" });
    const got = await store.acquireLease(req({ platform }));
    if (!got.ok) throw new Error("expected a lease");
    // A forged lease naming A's account under tenant B touches nothing.
    expect(await store.heartbeatLease({ ...got.lease, tenantId: "B" }, 60_000, Date.now())).toBe(false);
    await store.releaseLease({ ...got.lease, tenantId: "B" }, {}, Date.now());
    expect(await store.heartbeatLease(got.lease, 60_000, Date.now())).toBe(true);
  });

  it("org-dedicated accounts are leased by id only, never by the pool", async () => {
    const org = new OrgAccountStore();
    const acct = await org.enroll({ tenantId: "A", platform, label: `${platform}-org`, externalOrgId: "org-a", proxyUrl: "http://p:1" });
    expect(await store.acquireLease(req({ platform }))).toEqual({ ok: false, reason: "none_available" });
    const now = Date.now();
    const got = await org.acquireLease(req({ platform, accountId: acct.id, purpose: "browse", now }));
    expect(got.ok).toBe(true);
    expect(await org.acquireLease(req({ platform, accountId: acct.id, now: now + 5 }))).toEqual({ ok: false, reason: "busy", retryAfterMs: 59_995 });
  });
});
