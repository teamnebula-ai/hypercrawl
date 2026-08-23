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
 * Outcome mapping (the caller classifies the capture result):
 *  - "ok"   → markOk    (records came back): healthy, stamp lastOkAt, clear cooldown.
 *  - "soft" → markCooling (empty/rate-limited): cool down, still in the pool.
 *  - "hard" → markBanned  (login wall / challenge on an authed session): out, ban++.
 */

import {
  selectAccount,
  markOk,
  markCooling,
  markBanned,
  DEFAULT_COOLDOWN_MS,
  type PoolAccount,
} from "@hypercrawl/platforms";
import type { AccountMeta, AccountHealthPatch, StorageState } from "@hypercrawl/registry";

/** The subset of AccountStore this module needs, injected so tests pass fakes. */
export interface AccountSessionDeps {
  listMeta(tenantId: string, platform: string): Promise<AccountMeta[]>;
  getState(tenantId: string, id: string): Promise<StorageState | null>;
  markHealth(tenantId: string, id: string, patch: AccountHealthPatch): Promise<void>;
}

export interface AcquiredSession {
  account: AccountMeta;
  storageState: StorageState;
  /** Sticky residential exit this account is pinned to, if any. */
  proxyUrl?: string;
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
): Promise<AcquiredSession | null> {
  const metas = await deps.listMeta(tenantId, platform);
  const chosen = selectAccount(metas as readonly PoolAccount[], platform, now);
  if (!chosen) return null;
  const storageState = await deps.getState(tenantId, chosen.id);
  if (!storageState) return null;
  const account = metas.find((m) => m.id === chosen.id) ?? (chosen as unknown as AccountMeta);
  return {
    account,
    storageState,
    ...(account.proxyUrl ? { proxyUrl: account.proxyUrl } : {}),
  };
}

export type SessionOutcome = "ok" | "soft" | "hard";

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
): Promise<void> {
  const a = account as unknown as PoolAccount;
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
  await deps.markHealth(tenantId, account.id, patch);
}
