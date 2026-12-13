/**
 * AccountPool — pure selection + health state for the per-platform account pool
 * (spec milestone 5). The ban-heavy platforms (Instagram, LinkedIn, Facebook, X)
 * ban ACCOUNTS, not only IPs, so native extraction there draws from a pool of
 * authenticated accounts, each pinned to a sticky residential exit.
 *
 * This module is deliberately PURE: no DB, no clock, no proxy. The persistence
 * layer (`@hypercrawl/registry` accounts store) loads rows and writes back the
 * transitions this module returns; `now` is passed in. That keeps selection,
 * ban, and cooldown logic exhaustively unit-testable with fakes.
 *
 * Degradation is the CALLER's concern: when `selectAccount` returns null (no
 * healthy account for the platform), the provider falls back to `unblockerFetch`
 * and tags the result `engine: "native:degraded-unblocker"` — loud, slower, and
 * non-fatal, never a silent empty result.
 */

export type AccountHealth = "healthy" | "cooling" | "banned" | "unverified";

/** One pooled account. Mirrors the `platform_accounts` row, clock as epoch ms. */
export interface PoolAccount {
  id: string;
  platform: string;
  label: string;
  /** Sticky residential exit this account is pinned to (stable for its lifetime). */
  proxyUrl?: string;
  health: AccountHealth;
  /** Times this account has been banned (monotonic, for triage). */
  banCount: number;
  /** Last successful use (epoch ms); undefined = never used. */
  lastOkAt?: number;
  /** While cooling, not selectable until now >= cooldownUntil (epoch ms). */
  cooldownUntil?: number;
}

/** Default soft-failure cooldown: 30 minutes. */
export const DEFAULT_COOLDOWN_MS = 30 * 60_000;

/**
 * Is this account usable right now?
 *  - `healthy`         → yes
 *  - `cooling`         → yes ONCE its cooldown has elapsed (rate-limit lifted)
 *  - `banned`/`unverified` → no
 * `unverified` is excluded on purpose: an account must be proven (marked ok at
 * least once, moving it to healthy) before the pool routes real traffic to it.
 */
export function isEligible(a: PoolAccount, now: number): boolean {
  if (a.health === "healthy") return true;
  if (a.health === "cooling") return a.cooldownUntil === undefined || a.cooldownUntil <= now;
  return false;
}

/**
 * Select the least-recently-used eligible account for `platform`, or null.
 *
 * LRU by `lastOkAt` (a never-used account sorts first, so a fresh account is
 * tried before re-hitting a recently-used one — spreading load across the pool).
 * Ties break by id for determinism. Pure: callers pass the current account list
 * and `now`; nothing here reads a clock or a DB.
 */
export function selectAccount(
  accounts: readonly PoolAccount[],
  platform: string,
  now: number,
): PoolAccount | null {
  const eligible = accounts.filter((a) => a.platform === platform && isEligible(a, now));
  if (eligible.length === 0) return null;
  return eligible.reduce((best, a) => {
    const ba = best.lastOkAt ?? -1;
    const aa = a.lastOkAt ?? -1;
    if (aa < ba) return a;
    if (aa > ba) return best;
    return a.id < best.id ? a : best;
  });
}

/** Mark a successful use: back to healthy, stamp lastOkAt, clear any cooldown. */
export function markOk(a: PoolAccount, now: number): PoolAccount {
  const { cooldownUntil: _drop, ...rest } = a;
  return { ...rest, health: "healthy", lastOkAt: now };
}

/**
 * Mark a SOFT failure (rate limit): cool the account down for `cooldownMs`
 * rather than burning it. It becomes eligible again once the cooldown elapses.
 */
export function markCooling(a: PoolAccount, now: number, cooldownMs = DEFAULT_COOLDOWN_MS): PoolAccount {
  return { ...a, health: "cooling", cooldownUntil: now + cooldownMs };
}

/**
 * Mark a HARD failure (ban / challenge_required / authwall on an authed
 * session): the account is out, ban count increments, and the caller should
 * retry the request on the next healthy account.
 */
export function markBanned(a: PoolAccount): PoolAccount {
  return { ...a, health: "banned", banCount: a.banCount + 1 };
}

// ===========================================================================
// Leasing (Phase 3, Q2). An account in use is HELD: one holder at a time, for a
// TTL the holder renews with heartbeats, so a crashed worker's account is
// reclaimed once its lease expires. Each lease also spends one unit of the
// account's hourly and daily budget, and a detected block cools the account
// down exponentially (capped). The Postgres implementation lives in
// @hypercrawl/registry (account-leases.ts); `MemoryAccountLeases` below is the
// same contract for a process with no database.
// ===========================================================================

/** Actions per account per hour / per day. 0 = unlimited. */
export interface LeaseBudget {
  perHour: number;
  perDay: number;
}

/** Lease + health fields a store reports next to the pool metadata (all optional). */
export interface LeaseState {
  /** The current holder's lease runs until this epoch ms (absent / past = free). */
  leaseExpiresAt?: number;
  leasePurpose?: string;
  /** Last time the account was handed out (epoch ms), for LRU fairness. */
  lastLeasedAt?: number;
  /** Consecutive detected blocks; the next cooldown is base * 2^strikes. */
  strikes?: number;
  /** A login wall was seen: the account needs a new login before it is used. */
  reauthRequired?: boolean;
  hourWindowStart?: number;
  hourCount?: number;
  dayWindowStart?: number;
  dayCount?: number;
}

export interface LeaseRequest {
  tenantId: string;
  platform: string;
  /** Why the account is held (capture, verify, browse, action...); shown in listings. */
  purpose: string;
  /** Who holds it (host:pid:nonce); diagnostic only — the lease id is the fence. */
  holder: string;
  ttlMs: number;
  now: number;
  budget: LeaseBudget;
  /**
   * Lease exactly this account (an org-dedicated account, or a verify of one
   * label). Health is the caller's check then; only holder and budget apply.
   * Absent: pick the least-recently-used healthy POOLED account of `platform`.
   */
  accountId?: string;
}

export interface AccountLease {
  leaseId: string;
  accountId: string;
  tenantId: string;
  platform: string;
  purpose: string;
  holder: string;
  acquiredAt: number;
  expiresAt: number;
  /** Strikes on the account when the lease was taken (drives the next cooldown). */
  strikes: number;
}

export type LeaseRefusalReason = "none_available" | "busy" | "budget" | "reauth" | "not_found";
export type LeaseAcquireResult =
  | { ok: true; lease: AccountLease }
  | { ok: false; reason: LeaseRefusalReason; retryAfterMs?: number };

/** What a holder writes back with its release (lease row fields only). */
export interface LeaseOutcome {
  strikes?: number;
  reauthRequired?: boolean;
  lastBlockReason?: string | null;
  /** The account was held but never used (refused before the op): give the budget unit back. */
  refund?: boolean;
}

/**
 * The lease contract both implementations satisfy. `candidates` is read only by
 * the in-memory implementation (Postgres selects in SQL).
 */
export interface AccountLeaser {
  acquireLease(req: LeaseRequest, candidates?: readonly (PoolAccount & LeaseState)[]): Promise<LeaseAcquireResult>;
  /** Extend a live lease; false when it was lost (expired and taken, or released). */
  heartbeatLease(lease: AccountLease, ttlMs: number, now: number): Promise<boolean>;
  /**
   * Free the account (only while `lease` is still the current one) and write the
   * outcome fields to the account's lease row either way.
   */
  releaseLease(lease: AccountLease, outcome: LeaseOutcome, now: number): Promise<void>;
}

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
/** Default lease TTL: long enough for one capture, short enough to reclaim a crash quickly. */
export const DEFAULT_LEASE_TTL_MS = 120_000;
export const DEFAULT_BLOCK_COOLDOWN_BASE_MS = 15 * 60_000;
export const DEFAULT_BLOCK_COOLDOWN_MAX_MS = 24 * HOUR_MS;

/** Start of the fixed UTC window (hour or day) that `now` falls in. */
export function windowStart(now: number, size: number): number {
  return Math.floor(now / size) * size;
}

/** Uses already spent in the current hour / day (a window that rolled over counts 0). */
export function budgetUse(s: LeaseState, now: number): { hour: number; day: number } {
  return {
    hour: s.hourWindowStart === windowStart(now, HOUR_MS) ? s.hourCount ?? 0 : 0,
    day: s.dayWindowStart === windowStart(now, DAY_MS) ? s.dayCount ?? 0 : 0,
  };
}

/** ms until the budget frees a unit, or 0 when one is available now. */
export function budgetRetryAfterMs(s: LeaseState, now: number, budget: LeaseBudget): number {
  const use = budgetUse(s, now);
  let wait = 0;
  if (budget.perDay > 0 && use.day >= budget.perDay) wait = Math.max(wait, windowStart(now, DAY_MS) + DAY_MS - now);
  if (budget.perHour > 0 && use.hour >= budget.perHour) wait = Math.max(wait, windowStart(now, HOUR_MS) + HOUR_MS - now);
  return wait;
}

/** The budget windows after spending one unit at `now`. */
export function spendBudget(s: LeaseState, now: number): Required<Pick<LeaseState, "hourWindowStart" | "hourCount" | "dayWindowStart" | "dayCount">> {
  const use = budgetUse(s, now);
  return {
    hourWindowStart: windowStart(now, HOUR_MS), hourCount: use.hour + 1,
    dayWindowStart: windowStart(now, DAY_MS), dayCount: use.day + 1,
  };
}

/** Held by a live lease right now? */
export function isLeased(s: LeaseState, now: number): boolean {
  return s.leaseExpiresAt !== undefined && s.leaseExpiresAt > now;
}

/** Pool-eligible (health), free (no live lease), logged in, and within budget. */
export function isLeasable(a: PoolAccount & LeaseState, now: number, budget: LeaseBudget): boolean {
  return isEligible(a, now) && !isLeased(a, now) && !a.reauthRequired && budgetRetryAfterMs(a, now, budget) === 0;
}

/** LRU key: last hand-out, else last success, else never (-1, sorts first). */
function lruKey(a: PoolAccount & LeaseState): number {
  return Math.max(a.lastLeasedAt ?? -1, a.lastOkAt ?? -1);
}

/**
 * The least-recently-used leasable account for `platform`, or null. Same
 * fairness as selectAccount, but an account counts as used when it was HANDED
 * OUT (lastLeasedAt), not only when it last succeeded, so concurrent workers
 * spread across the pool instead of piling onto one never-successful account.
 */
export function selectLeasable(
  accounts: readonly (PoolAccount & LeaseState)[],
  platform: string,
  now: number,
  budget: LeaseBudget,
): (PoolAccount & LeaseState) | null {
  const ok = accounts.filter((a) => a.platform === platform && isLeasable(a, now, budget));
  if (ok.length === 0) return null;
  return ok.reduce((best, a) => {
    const d = lruKey(a) - lruKey(best);
    if (d < 0) return a;
    if (d > 0) return best;
    return a.id < best.id ? a : best;
  });
}

/** Cooldown after the (strikes+1)-th consecutive block: base * 2^strikes, capped. */
export function blockCooldownMs(
  strikes: number,
  baseMs = DEFAULT_BLOCK_COOLDOWN_BASE_MS,
  maxMs = DEFAULT_BLOCK_COOLDOWN_MAX_MS,
): number {
  const n = Math.max(0, Math.min(30, Math.floor(strikes)));
  return Math.min(maxMs, baseMs * 2 ** n);
}

export interface CooldownPolicy {
  baseMs: number;
  maxMs: number;
}

/**
 * Health event a holder reports when it releases:
 *  - ok    → healthy, strikes reset, re-auth cleared
 *  - block → a block / challenge page: cooling for blockCooldownMs(strikes), strikes+1
 *  - login → a login wall: needs a new login (out of the pool until re-enrolled)
 *  - ban   → banned (ban count +1)
 */
export type HealthEvent = "ok" | "block" | "login" | "ban";

/** Pure transition for a health event: the new pool row and the lease outcome to write. */
export function applyHealthEvent(
  a: PoolAccount,
  strikes: number,
  event: HealthEvent,
  now: number,
  policy: CooldownPolicy = { baseMs: DEFAULT_BLOCK_COOLDOWN_BASE_MS, maxMs: DEFAULT_BLOCK_COOLDOWN_MAX_MS },
  reason?: string,
): { account: PoolAccount; outcome: LeaseOutcome } {
  switch (event) {
    case "ok":
      return { account: markOk(a, now), outcome: { strikes: 0, reauthRequired: false, lastBlockReason: null } };
    case "block": {
      const ms = blockCooldownMs(strikes, policy.baseMs, policy.maxMs);
      // Never shorten a longer cooldown already in force (e.g. a platform's own Retry-After).
      const until = Math.max(now + ms, a.cooldownUntil ?? 0);
      return {
        account: { ...a, health: "cooling", cooldownUntil: until },
        outcome: { strikes: strikes + 1, lastBlockReason: reason ?? "block" },
      };
    }
    case "login":
      return { account: { ...a, health: "unverified" }, outcome: { reauthRequired: true, lastBlockReason: reason ?? "login" } };
    case "ban":
      return { account: markBanned(a), outcome: { strikes: strikes + 1, lastBlockReason: reason ?? "ban" } };
  }
}

interface MemoryLease extends LeaseState {
  leaseId?: string;
  platform: string;
}

/**
 * In-process leases for a server with no database: the same contract as the
 * Postgres store, serialized by the event loop instead of row locks. Pool
 * selection reads the `candidates` the caller already listed.
 */
export class MemoryAccountLeases implements AccountLeaser {
  private rows = new Map<string, MemoryLease>();
  private seq = 0;
  private key(tenantId: string, accountId: string): string {
    return `${tenantId}\u0000${accountId}`;
  }

  /** Lease fields for one account (for listings and tests). */
  state(tenantId: string, accountId: string): LeaseState | undefined {
    const r = this.rows.get(this.key(tenantId, accountId));
    if (!r) return undefined;
    const { leaseId: _l, platform: _p, ...rest } = r;
    return rest;
  }

  async acquireLease(req: LeaseRequest, candidates: readonly (PoolAccount & LeaseState)[] = []): Promise<LeaseAcquireResult> {
    const { tenantId, now, budget } = req;
    const merged = (a: PoolAccount & LeaseState) => ({ ...a, ...(this.rows.get(this.key(tenantId, a.id)) ?? {}) });
    let id: string;
    if (req.accountId) {
      const row = this.rows.get(this.key(tenantId, req.accountId)) ?? { platform: req.platform };
      if (isLeased(row, now)) return { ok: false, reason: "busy", retryAfterMs: row.leaseExpiresAt! - now };
      const wait = budgetRetryAfterMs(row, now, budget);
      if (wait > 0) return { ok: false, reason: "budget", retryAfterMs: wait };
      id = req.accountId;
    } else {
      const pool = candidates.filter((a) => !(a as { dedicated?: true }).dedicated).map(merged);
      const chosen = selectLeasable(pool, req.platform, now, budget);
      if (!chosen) return { ok: false, reason: "none_available" };
      id = chosen.id;
    }
    const k = this.key(tenantId, id);
    const prev = this.rows.get(k) ?? { platform: req.platform };
    const leaseId = `mem-${process.pid}-${++this.seq}`;
    this.rows.set(k, {
      ...prev, ...spendBudget(prev, now),
      leaseId, leasePurpose: req.purpose, leaseExpiresAt: now + req.ttlMs, lastLeasedAt: now,
    });
    return {
      ok: true,
      lease: {
        leaseId, accountId: id, tenantId, platform: req.platform, purpose: req.purpose, holder: req.holder,
        acquiredAt: now, expiresAt: now + req.ttlMs, strikes: prev.strikes ?? 0,
      },
    };
  }

  async heartbeatLease(lease: AccountLease, ttlMs: number, now: number): Promise<boolean> {
    const r = this.rows.get(this.key(lease.tenantId, lease.accountId));
    if (!r || r.leaseId !== lease.leaseId || !isLeased(r, now)) return false;
    r.leaseExpiresAt = now + ttlMs;
    return true;
  }

  async releaseLease(lease: AccountLease, outcome: LeaseOutcome, _now: number): Promise<void> {
    const r = this.rows.get(this.key(lease.tenantId, lease.accountId));
    if (!r) return;
    if (r.leaseId === lease.leaseId) {
      delete r.leaseId;
      delete r.leaseExpiresAt;
      delete r.leasePurpose;
    }
    if (outcome.strikes !== undefined) r.strikes = outcome.strikes;
    if (outcome.reauthRequired !== undefined) r.reauthRequired = outcome.reauthRequired;
    if (outcome.refund) {
      r.hourCount = Math.max(0, (r.hourCount ?? 0) - 1);
      r.dayCount = Math.max(0, (r.dayCount ?? 0) - 1);
    }
  }

  /** Clear the re-auth flag after a new login is saved (mirrors the Postgres store). */
  clearReauth(tenantId: string, accountId: string): void {
    const r = this.rows.get(this.key(tenantId, accountId));
    if (r) r.reauthRequired = false;
  }
}

/** Budget for one platform from the environment (0 = unlimited). */
export function leaseBudgetFor(platform: string, env: Record<string, string | undefined>): LeaseBudget {
  const num = (raw: string | undefined, fallback: number) => {
    const n = Number(raw);
    return raw !== undefined && raw.trim() !== "" && Number.isInteger(n) && n >= 0 ? n : fallback;
  };
  const perHour = num(env.HYPERCRAWL_ACCOUNT_HOURLY_BUDGET, 60);
  let perDay = num(env.HYPERCRAWL_ACCOUNT_DAILY_BUDGET, 500);
  // Instagram already has a per-account daily backstop; reuse it as the daily budget.
  if (platform === "instagram") perDay = num(env.HYPERCRAWL_INSTAGRAM_DAILY_CEILING, 1000);
  return { perHour, perDay };
}

/** Lease TTL and block-cooldown policy from the environment. */
export function leasePolicyFrom(env: Record<string, string | undefined>): { ttlMs: number; cooldown: CooldownPolicy } {
  const num = (raw: string | undefined, fallback: number, min: number) => {
    const n = Number(raw);
    return raw !== undefined && raw.trim() !== "" && Number.isFinite(n) && n >= min ? n : fallback;
  };
  const baseMs = num(env.HYPERCRAWL_ACCOUNT_COOLDOWN_BASE_MS, DEFAULT_BLOCK_COOLDOWN_BASE_MS, 1000);
  return {
    ttlMs: num(env.HYPERCRAWL_ACCOUNT_LEASE_TTL_MS, DEFAULT_LEASE_TTL_MS, 5000),
    cooldown: { baseMs, maxMs: Math.max(baseMs, num(env.HYPERCRAWL_ACCOUNT_COOLDOWN_MAX_MS, DEFAULT_BLOCK_COOLDOWN_MAX_MS, 1000)) },
  };
}
