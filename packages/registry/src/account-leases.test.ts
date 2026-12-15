/**
 * Postgres account leases through the real restricted runtime login (RLS-bound
 * app role via withTenantContext): contention with zero double-use, TTL expiry
 * reclaims a crashed holder, heartbeat/release are fenced by lease id, cooling
 * and re-auth accounts are never leased, budgets run out, and tenant B can
 * never lease tenant A's account. Runs only where a container runtime exists.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Under full-suite load the 800 lease transactions can take minutes; the assertions do not depend on speed. */
const CONTENTION_TIMEOUT_MS = 600_000;

/** The database clock (epoch ms): the only clock leases are judged by. */
async function dbNow(): Promise<number> {
  const { rows } = await env!.admin.query<{ t: Date }>("SELECT now() AS t");
  return rows[0]!.t.getTime();
}

/** Move every lease on `platform` `ms` into the past (as if that much database time went by). */
async function ageLeases(platform: string, ms: number): Promise<void> {
  await env!.admin.query(
    `UPDATE hypercrawl.account_leases l SET lease_expires_at = l.lease_expires_at - make_interval(secs => $2::double precision / 1000),
       heartbeat_at = l.heartbeat_at - make_interval(secs => $2::double precision / 1000)
     FROM hypercrawl.platform_accounts pa WHERE pa.id = l.account_id AND pa.platform = $1`, [platform, ms]);
}

/** Move one account's cooldown `ms` into the past. */
async function ageCooldown(id: string, ms: number): Promise<void> {
  await env!.admin.query(
    "UPDATE hypercrawl.platform_accounts SET cooldown_until = cooldown_until - make_interval(secs => $2::double precision / 1000) WHERE id = $1",
    [id, ms]);
}

/** Run `fn` on a worker whose host clock is `skewMs` off (Date.now and the `now` it passes). */
async function onSkewedHost<T>(skewMs: number, fn: (now: number) => Promise<T>): Promise<T> {
  const real = Date.now.bind(Date);
  const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + skewMs);
  try { return await fn(Date.now()); } finally { spy.mockRestore(); }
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
    // No random wall-clock sleeps: holds are a fixed 1-3 ms, and a refused worker
    // waits for the NEXT release (20 ms fallback) instead of spinning through its
    // rounds. The overlap that would expose a double-use comes from 20 workers
    // racing on 3 rows, and how many rounds succeed follows the release events,
    // so a loaded machine only slows the test down instead of changing it.
    let waiting: Array<() => void> = [];
    const nextRelease = () => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 20);
      waiting.push(() => { clearTimeout(timer); resolve(); });
    });
    const released = () => { const w = waiting; waiting = []; for (const wake of w) wake(); };
    const worker = async (w: number) => {
      for (let round = 0; round < 40; round++) {
        const got = await store.acquireLease(req({ platform, now: Date.now() }));
        if (!got.ok) { refused++; await nextRelease(); continue; }
        const id = got.lease.accountId;
        if (inUse.has(id)) doubleUse++;
        inUse.add(id);
        acquired++;
        perAccount.set(id, (perAccount.get(id) ?? 0) + 1);
        await sleep(1 + ((w + round) % 3));
        inUse.delete(id);
        await store.releaseLease(got.lease, { strikes: 0 }, Date.now());
        released();
      }
    };
    await Promise.all(Array.from({ length: 20 }, (_, w) => worker(w)));
    console.info(`[lease contention] acquired=${acquired} refused=${refused} doubleUse=${doubleUse} perAccount=${JSON.stringify([...perAccount.values()])}`);
    expect(doubleUse).toBe(0);
    expect(acquired + refused).toBe(800);
    expect(acquired).toBeGreaterThan(90);
    // Every account served traffic (LRU spreads the load).
    expect([...perAccount.keys()].sort()).toEqual(ids);
    // Everything was released.
    expect((await store.listMeta("A", platform)).every((m) => m.leaseExpiresAt === undefined)).toBe(true);
  }, CONTENTION_TIMEOUT_MS);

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
    const leases = [(a as { lease: AccountLease }).lease, (b as { lease: AccountLease }).lease];
    expect(held.every((m) => leases.some((l) => l.accountId === m.id && l.expiresAt === m.leaseExpiresAt) && m.leasePurpose === "capture")).toBe(true);
  });

  it("TTL expiry reclaims a crashed holder; the stale holder can neither heartbeat nor release", async () => {
    await seed(store, "A", platform, 1);
    const crashed = await store.acquireLease(req({ platform, ttlMs: 10_000 }));
    expect(crashed.ok).toBe(true);
    expect((await store.acquireLease(req({ platform }))).ok).toBe(false);
    // The holder died 10 s ago (by the database clock): its lease has run out.
    await ageLeases(platform, 10_001);
    const next = await store.acquireLease(req({ platform }));
    expect(next.ok).toBe(true);
    const stale = (crashed as { lease: AccountLease }).lease;
    const live = (next as { lease: AccountLease }).lease;
    expect(live.leaseId).not.toBe(stale.leaseId);
    expect(await store.heartbeatLease(stale, 10_000, Date.now())).toBe(false);
    await store.releaseLease(stale, {}, Date.now());
    // The live lease survived the stale release and still heartbeats.
    expect(await store.heartbeatLease(live, 10_000, Date.now())).toBe(true);
    expect((await store.acquireLease(req({ platform }))).ok).toBe(false);
  });

  it("a cooling (post-block) account is never leased until its cooldown passes", async () => {
    const [id] = await seed(store, "A", platform, 1);
    await store.markHealth("A", id!, { health: "cooling", cooldownUntil: Date.now() + 60_000 });
    expect(await store.acquireLease(req({ platform }))).toEqual({ ok: false, reason: "none_available" });
    await ageCooldown(id!, 59_000);
    expect(await store.acquireLease(req({ platform }))).toEqual({ ok: false, reason: "none_available" });
    await ageCooldown(id!, 1_001);
    expect((await store.acquireLease(req({ platform }))).ok).toBe(true);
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
    const budget = { perHour: 2, perDay: 3 };
    const use = async () => {
      const got = await store.acquireLease(req({ platform, budget }));
      if (got.ok) await store.releaseLease(got.lease, {}, Date.now());
      return got;
    };
    expect((await use()).ok).toBe(true);
    expect((await use()).ok).toBe(true);
    expect(await use()).toEqual({ ok: false, reason: "none_available" });
    const before = await dbNow();
    const named = await store.acquireLease(req({ platform, budget, accountId: id! }));
    const after = await dbNow();
    // Retry-after runs to the top of the hour by the DATABASE clock.
    const top = (t: number) => Math.floor(t / 3_600_000) * 3_600_000 + 3_600_000;
    expect(named).toMatchObject({ ok: false, reason: "budget" });
    const wait = (named as { retryAfterMs: number }).retryAfterMs;
    expect(wait).toBeLessThanOrEqual(top(before) - before);
    expect(wait).toBeGreaterThanOrEqual(top(after) - after - 1);
    // An hour later the hourly budget is back, until the day's 3 run out.
    await env!.admin.query(
      `UPDATE hypercrawl.account_leases SET hour_window_start = hour_window_start - interval '1 hour' WHERE account_id = $1`, [id]);
    expect((await use()).ok).toBe(true);
    await env!.admin.query(
      `UPDATE hypercrawl.account_leases SET hour_window_start = hour_window_start - interval '1 hour' WHERE account_id = $1`, [id]);
    expect((await use()).ok).toBe(false);
  });

  it("a refunded (unused) lease gives its budget unit back", async () => {
    await seed(store, "A", platform, 1);
    const budget = { perHour: 1, perDay: 0 };
    const got = await store.acquireLease(req({ platform, budget }));
    if (!got.ok) throw new Error("expected a lease");
    await store.releaseLease(got.lease, { refund: true }, Date.now());
    expect((await store.acquireLease(req({ platform, budget }))).ok).toBe(true);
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
    const got = await org.acquireLease(req({ platform, accountId: acct.id, purpose: "browse" }));
    expect(got.ok).toBe(true);
    const busy = await org.acquireLease(req({ platform, accountId: acct.id }));
    expect(busy).toMatchObject({ ok: false, reason: "busy" });
    const retry = (busy as { retryAfterMs: number }).retryAfterMs;
    expect(retry).toBeGreaterThan(55_000);
    expect(retry).toBeLessThanOrEqual(60_000);
  });
  describe("host clock skew (two workers, clocks 5 minutes apart either way)", () => {
    const SKEW = 5 * 60_000;
    afterEach(() => vi.restoreAllMocks());

    it("a worker 5 min ahead cannot steal a live lease taken by a worker 5 min behind", async () => {
      await seed(store, "A", platform, 1);
      const slow = await onSkewedHost(-SKEW, (now) => store.acquireLease(req({ platform, now, ttlMs: 60_000 })));
      expect(slow.ok).toBe(true);
      const stolen = await onSkewedHost(SKEW, (now) => store.acquireLease(req({ platform, now })));
      expect(stolen).toEqual({ ok: false, reason: "none_available" });
      // Expiry is stamped from the database clock, not the holder's.
      const t = await dbNow();
      const lease = (slow as { lease: AccountLease }).lease;
      expect(Math.abs(lease.expiresAt - (t + 60_000))).toBeLessThan(5_000);
      expect(Math.abs(lease.acquiredAt - t)).toBeLessThan(5_000);
      // The slow holder's heartbeat still lands and extends from now().
      expect(await onSkewedHost(-SKEW, (now) => store.heartbeatLease(lease, 60_000, now))).toBe(true);
      expect((await onSkewedHost(SKEW, (now) => store.acquireLease(req({ platform, now })))).ok).toBe(false);
    });

    it("a crashed holder whose clock ran 5 min ahead is reclaimed after its TTL, not 5 min later", async () => {
      await seed(store, "A", platform, 1);
      const fast = await onSkewedHost(SKEW, (now) => store.acquireLease(req({ platform, now, ttlMs: 10_000 })));
      expect(fast.ok).toBe(true);
      await ageLeases(platform, 10_001);
      const next = await onSkewedHost(-SKEW, (now) => store.acquireLease(req({ platform, now })));
      expect(next.ok).toBe(true);
    });

    it("a named account's retry-after is measured on the database clock", async () => {
      const [id] = await seed(store, "A", platform, 1);
      expect((await onSkewedHost(-SKEW, (now) => store.acquireLease(req({ platform, now, ttlMs: 60_000, accountId: id! })))).ok).toBe(true);
      const busy = await onSkewedHost(SKEW, (now) => store.acquireLease(req({ platform, now, accountId: id! })));
      expect(busy).toMatchObject({ ok: false, reason: "busy" });
      const retry = (busy as { retryAfterMs: number }).retryAfterMs;
      expect(retry).toBeGreaterThan(55_000);
      expect(retry).toBeLessThanOrEqual(60_000);
    });

    it("a cooldown written by a worker 5 min behind still holds for its full length", async () => {
      const [id] = await seed(store, "A", platform, 1);
      await onSkewedHost(-SKEW, (now) => store.markHealth("A", id!, { health: "cooling", cooldownUntil: now + 60_000 }));
      expect(await onSkewedHost(SKEW, (now) => store.acquireLease(req({ platform, now })))).toEqual({ ok: false, reason: "none_available" });
      expect(await onSkewedHost(-SKEW, (now) => store.acquireLease(req({ platform, now })))).toEqual({ ok: false, reason: "none_available" });
      await ageCooldown(id!, 60_001);
      expect((await onSkewedHost(SKEW, (now) => store.acquireLease(req({ platform, now })))).ok).toBe(true);
    });

    it("budget windows follow the database clock, not the worker's", async () => {
      await seed(store, "A", platform, 1);
      const budget = { perHour: 1, perDay: 0 };
      // Two workers an hour boundary apart on their own clocks still share one hourly window.
      const a = await onSkewedHost(-SKEW, (now) => store.acquireLease(req({ platform, now, budget })));
      if (!a.ok) throw new Error("expected a lease");
      await store.releaseLease(a.lease, {}, Date.now());
      const hourAhead = await onSkewedHost(60 * 60_000, (now) => store.acquireLease(req({ platform, now, budget })));
      expect(hourAhead).toEqual({ ok: false, reason: "none_available" });
    });
  });
});
