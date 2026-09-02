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
