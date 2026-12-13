/**
 * Account-session orchestration for native Path-B providers whose platforms ban
 * ACCOUNTS, not just IPs (Instagram, X, Facebook, LinkedIn). Live verification
 * proved IG and X login-wall anonymous browsers, so those providers must drive an
 * AUTHENTICATED session: select a healthy pooled account, load its encrypted
 * storageState, pin it to its sticky residential exit, and write back the pool
 * transition after the capture.
 *
 * PURE over injected store methods (`AccountSessionDeps`) and `now`, so selection
 * and the ok/soft/hard health transitions are exhaustively unit-testable with
 * fakes — no DB, no clock, no browser. The mcp-server glue passes the real
 * `AccountStore` methods and drives the browser; this module owns the policy.
 *
 * Every acquired session HOLDS A LEASE on its account (account-lease.ts): one
 * holder at a time, TTL + heartbeat, one unit of the account's hourly/daily
 * budget, LRU across the pool. The lease is released with the outcome.
 *
 * Outcome mapping (the caller classifies the capture result):
 *  - "ok"    → markOk    (records came back): healthy, stamp lastOkAt, clear cooldown, strikes 0.
 *  - "soft"  → markCooling (empty result): cool down, still in the pool.
 *  - "block" → a block/challenge page: cooling for base * 2^strikes (capped), strikes+1.
 *  - "login" → a login wall: needs a new login (unverified + re-auth flag), out of the pool.
 *  - "hard"  → markBanned: out, ban++.
 */

import {
  markOk,
  markCooling,
  markBanned,
  applyHealthEvent,
  DEFAULT_COOLDOWN_MS,
  type AccountLease,
  type AccountLeaser,
  type CooldownPolicy,
  type LeaseOutcome,
  type PoolAccount,
} from "@hypercrawl/platforms";
import type { AccountMeta, AccountHealthPatch, StorageState } from "@hypercrawl/registry";
import { LEASE_HOLDER, leaseConfig, leaserFor } from "./account-lease.js";

/**
 * The subset of AccountStore this module needs, injected so tests pass fakes.
 * The lease methods are optional: a store without them leases in memory.
 */
export interface AccountSessionDeps extends Partial<AccountLeaser> {
  listMeta(tenantId: string, platform: string): Promise<AccountMeta[]>;
  getState(tenantId: string, id: string): Promise<StorageState | null>;
  markHealth(tenantId: string, id: string, patch: AccountHealthPatch): Promise<void>;
}

export interface AcquiredSession {
  account: AccountMeta;
  storageState: StorageState;
  /** Sticky residential exit this account is pinned to, if any. */
  proxyUrl?: string;
  /** The lease held on `account` until releaseAccountSession (absent only for legacy callers). */
  lease?: AccountLease;
}

export interface AcquireOpts {
  env?: Record<string, string | undefined>;
  purpose?: string;
}

/**
 * Select the LRU eligible account for `platform` and load its session. Returns
 * null when no account is eligible (empty pool / all banned or cooling) or the
 * chosen account has no stored session — the caller then falls back to the
 * anonymous path or degrades. `AccountMeta` is structurally the pool's
 * `PoolAccount`, so it selects over metadata without decrypting anything.
 */
export async function acquireAccountSession(
  deps: AccountSessionDeps,
  tenantId: string,
  platform: string,
  now: number,
  opts: AcquireOpts = {},
): Promise<AcquiredSession | null> {
  const metas = await deps.listMeta(tenantId, platform);
  const leaser = leaserFor(deps);
  const cfg = leaseConfig(opts.env ?? process.env, platform);
  const got = await leaser.acquireLease({
    tenantId, platform, purpose: opts.purpose ?? "capture", holder: LEASE_HOLDER,
    ttlMs: cfg.ttlMs, now, budget: cfg.budget,
  }, metas as unknown as readonly PoolAccount[]);
  if (!got.ok) return null;
  const { lease } = got;
  // An account enrolled after the listing above can win the lease; it has no
  // metadata here, so hand it back unused rather than drive it blind.
  const account = metas.find((m) => m.id === lease.accountId);
  const storageState = account ? await deps.getState(tenantId, lease.accountId) : null;
  if (!account || !storageState) {
    await leaser.releaseLease(lease, { refund: true }, now);
    return null;
  }
  return {
    account,
    storageState,
    ...(account.proxyUrl ? { proxyUrl: account.proxyUrl } : {}),
    lease,
  };
}

export type SessionOutcome = "ok" | "soft" | "hard" | "block" | "login";

export interface ReleaseOpts {
  /** The lease to free; its strikes drive the block cooldown. */
  lease?: AccountLease;
  cooldown?: CooldownPolicy;
  /** Why (e.g. the block signal), kept on the lease row for triage. */
  reason?: string;
  /** The account was never driven (refused before use): refund its budget unit. */
  unused?: boolean;
}

/**
 * Persist the pool transition for how the capture went. Pure over the pool's
 * transition functions; writes the resulting health columns through `markHealth`.
 */
export async function releaseAccountSession(
  deps: AccountSessionDeps,
  tenantId: string,
  account: AccountMeta,
  outcome: SessionOutcome,
  now: number,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  opts: ReleaseOpts = {},
): Promise<void> {
  const a = account as unknown as PoolAccount;
  const strikes = opts.lease?.strikes ?? account.strikes ?? 0;
  if (outcome === "block" || outcome === "login") {
    const next = applyHealthEvent(a, strikes, outcome, now, opts.cooldown, opts.reason);
    try {
      await deps.markHealth(tenantId, account.id, {
        health: next.account.health, banCount: next.account.banCount,
        lastOkAt: next.account.lastOkAt ?? null, cooldownUntil: next.account.cooldownUntil ?? null,
      });
    } finally {
      await freeLease(deps, opts, next.outcome, now);
    }
    return;
  }
  // Two-strike ban: the capture path can't tell an expired/login-walled session
  // from a genuinely-empty result (both surface as a null capture -> "soft"), so a
  // dead account would otherwise oscillate cool -> re-eligible -> fail -> cool
  // forever, never banning. If a SECOND consecutive failure lands while the account
  // is STILL cooling from the first (i.e. it was selected after cooldown elapsed and
  // failed again with no `ok` in between), escalate to banned so it drops out of
  // the pool and `banCount` rises for triage.
  const escalate = outcome === "soft" && a.health === "cooling";
  const effective: SessionOutcome = escalate ? "hard" : outcome;
  const next =
    effective === "ok"
      ? markOk(a, now)
      : effective === "soft"
        ? markCooling(a, now, cooldownMs)
        : markBanned(a);
  const patch: AccountHealthPatch = {
    health: next.health,
    banCount: next.banCount,
    lastOkAt: next.lastOkAt ?? null,
    cooldownUntil: next.cooldownUntil ?? null,
  };
  const leaseOutcome: LeaseOutcome = effective === "ok"
    ? { strikes: 0, reauthRequired: false, lastBlockReason: null }
    : effective === "hard" ? { strikes: strikes + 1, lastBlockReason: opts.reason ?? "ban" } : {};
  try {
    await deps.markHealth(tenantId, account.id, patch);
  } finally {
    await freeLease(deps, opts, leaseOutcome, now);
  }
}

/** Free the session's lease without touching account health (op skipped or never ran). */
export async function abandonAccountSession(
  deps: AccountSessionDeps, session: AcquiredSession, now: number, unused = false,
): Promise<void> {
  await freeLease(deps, { ...(session.lease ? { lease: session.lease } : {}), unused }, {}, now);
}

async function freeLease(deps: AccountSessionDeps, opts: ReleaseOpts, outcome: LeaseOutcome, now: number): Promise<void> {
  if (!opts.lease) return;
  try {
    await leaserFor(deps).releaseLease(opts.lease, opts.unused ? { ...outcome, refund: true } : outcome, now);
  } catch (err) {
    // The lease expires on its own (TTL); a failed release only delays reuse.
    console.warn(`[hypercrawl] account ${opts.lease.accountId}: lease release failed`, err);
  }
}
