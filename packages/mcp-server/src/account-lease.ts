/**
 * Glue between the account paths (pool captures, org-dedicated browsers) and
 * the lease contract in @hypercrawl/platforms. A store that implements the
 * lease methods (the Postgres AccountStore / OrgAccountStore) is used as is;
 * any other store (no database, test fakes) gets an in-process
 * MemoryAccountLeases, one per store object, with the same semantics.
 *
 * Env (packages/shared/src/config.ts): HYPERCRAWL_ACCOUNT_LEASE_TTL_MS,
 * HYPERCRAWL_ACCOUNT_COOLDOWN_BASE_MS, HYPERCRAWL_ACCOUNT_COOLDOWN_MAX_MS,
 * HYPERCRAWL_ACCOUNT_HOURLY_BUDGET, HYPERCRAWL_ACCOUNT_DAILY_BUDGET and, for
 * Instagram's daily budget, HYPERCRAWL_INSTAGRAM_DAILY_CEILING.
 */

import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import {
  MemoryAccountLeases, leaseBudgetFor, leasePolicyFrom,
  type AccountLease, type AccountLeaser, type CooldownPolicy, type LeaseBudget,
} from "@hypercrawl/platforms";

type Env = Record<string, string | undefined>;

/** This process's holder name (diagnostic; the lease id is the fence). */
export const LEASE_HOLDER = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

const fallbacks = new WeakMap<object, MemoryAccountLeases>();

/** True when the store itself implements durable (Postgres) leases. */
export function hasStoreLeases(store: object): boolean {
  const s = store as Partial<AccountLeaser>;
  return typeof s.acquireLease === "function" && typeof s.heartbeatLease === "function" && typeof s.releaseLease === "function";
}

/** The store's own leases, else this store's in-memory leases. */
export function leaserFor(store: object): AccountLeaser {
  if (hasStoreLeases(store)) return store as AccountLeaser;
  let m = fallbacks.get(store);
  if (!m) {
    m = new MemoryAccountLeases();
    fallbacks.set(store, m);
  }
  return m;
}

export interface LeaseConfig {
  ttlMs: number;
  cooldown: CooldownPolicy;
  budget: LeaseBudget;
}

export function leaseConfig(env: Env, platform: string): LeaseConfig {
  return { ...leasePolicyFrom(env), budget: leaseBudgetFor(platform, env) };
}

/**
 * Renew `lease` every ttl/3 until the returned stop() is called. A lost lease
 * (it expired and someone else took the account) is logged: the op in flight
 * cannot be recalled, but the next holder's lease is never extended.
 */
export function startHeartbeat(leaser: AccountLeaser, lease: AccountLease, ttlMs: number, now: () => number): () => void {
  let lost = false;
  const timer = setInterval(() => {
    if (lost) return;
    leaser.heartbeatLease(lease, ttlMs, now()).then((ok) => {
      if (!ok) {
        lost = true;
        console.warn(`[hypercrawl] account ${lease.accountId}: lease ${lease.leaseId} lost before the op finished`);
      }
    }, (err) => console.warn(`[hypercrawl] account ${lease.accountId}: lease heartbeat failed`, err));
  }, Math.max(1000, Math.floor(ttlMs / 3)));
  timer.unref?.();
  return () => clearInterval(timer);
}
