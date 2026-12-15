/**
 * Open a browser AS one named org-dedicated account (design: hyperscale#497,
 * section 4.3). Unlike the pool captures in account-capture.ts there is no
 * choice of account and no fallback: it is this account, through this
 * account's own exit, logged in, or it is a coded refusal.
 *
 *  - one call per account at a time: ACCOUNT_BUSY. The call holds a LEASE on the
 *    account (account_leases, TTL + heartbeat, reclaimed if this process dies);
 *    a store without lease methods leases in memory under the advisory `lock`
 *  - the account's hourly/daily budget is spent: RATE_LIMITED with retryAfterSec
 *  - no stored session, or a page that shows Instagram's login links: LOGIN_REQUIRED
 *  - no pinned exit: PROXY_ERROR (never the shared crawling exit)
 *  - inside a cooldown: RATE_LIMITED with retryAfterSec
 *
 * After the op it writes health back: `classify` says ok (healthy), soft
 * (cooling 15 min, doubling per consecutive failure up to the cap), rate_limited
 * (cooling a day, or longer once strikes outgrow it) or login (needs a new login),
 * and a login wall on the page also marks the account as needing a new login. It
 * also saves the browser's refreshed cookie jar, because Instagram rotates
 * cookies as the session is used and a jar never written back goes stale.
 */

import type { OrgAccount, StorageState } from "@hypercrawl/registry";
import { accountBrowserIdentity, withDrivablePage, type BrowserIdentity } from "@hypercrawl/core";
import { blockCooldownMs, type AccountLease, type AccountLeaser, type LeaseOutcome } from "@hypercrawl/platforms";
import { holdBrowserContext } from "./browser-gate.js";
import { hasStoreLeases, LEASE_HOLDER, leaseConfig, leaserFor, startHeartbeat } from "./account-lease.js";
import { IG_OPERATION_GAP_MS, IG_READ_BUDGET_MS, InstagramRequestDeferredError, instagramRetryAfterMs, limitInstagramRequestBudget, RATE_LIMIT_COOLDOWN_MS } from "./instagram-web.js";

/**
 * What an op's result says about the account: healthy, a soft failure (short
 * cooldown), rate-limited by Instagram (a day's cooldown), or logged out.
 */
export type AccountVerdict = "ok" | "soft" | "rate_limited" | "login";

export type AccountBrowserCode = "ACCOUNT_BUSY" | "ACCOUNT_NOT_FOUND" | "LOGIN_REQUIRED" | "PROXY_ERROR" | "RATE_LIMITED";
export type AccountBrowserResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: AccountBrowserCode; retryAfterSec?: number };

export interface AccountPage {
  url(): string;
  content(): Promise<string>;
}

export interface AccountBrowserDeps {
  /** Lease methods are optional: without them the call leases in memory (and takes `lock`). */
  store: Partial<AccountLeaser> & {
    get(tenantId: string, id: string): Promise<OrgAccount | null>;
    getSession(tenantId: string, id: string): Promise<StorageState | null>;
    markVerified(tenantId: string, id: string, v: {
      ok: boolean; now: number; cooldownMs: number; platformUserId?: string; platformUsername?: string;
    }): Promise<void>;
    markLoginRequired(tenantId: string, id: string): Promise<void>;
    refreshSession(tenantId: string, id: string, state: StorageState): Promise<number>;
  };
  /**
   * Run fn while holding `key`; `{ busy: true }` when another holder has it.
   * Only used when the store has no durable leases of its own.
   */
  lock?<T>(key: string, fn: () => Promise<T>): Promise<{ busy: true } | { busy: false; value: T }>;
  /**
   * Open a stealth browser with exactly this proxy and storageState, presenting the
   * account's own seeded identity (device, viewport, locale, timezone from its exit geo).
   */
  open(opts: { proxy: string; storageState: StorageState; identity: BrowserIdentity }): Promise<{
    page: unknown; close(): Promise<void>;
    /** The browser's whole cookie jar now, to write back after the op. */
    cookies?: () => Promise<StorageState["cookies"]>;
  }>;
  now?: () => number;
  /** Lease TTL, cooldown policy and budget source (defaults to process.env). */
  env?: Record<string, string | undefined>;
  /** What the lease is for, shown in account listings (default "browse"). */
  purpose?: string;
}

/** A failed op cools the account this long before it is used again. */
export const ACCOUNT_COOLDOWN_MS = 15 * 60_000;

/** Instagram serves its login wall as a 200 page, so look for it, not for a status. */
export function looksLoggedOut(url: string, html: string): boolean {
  return /instagram\.com\/accounts\/login/.test(url) || /href="(https:\/\/www\.instagram\.com)?\/accounts\/login\//.test(html);
}

function cookie(state: StorageState, name: string): string | undefined {
  return (state.cookies as Array<{ name?: string; value?: string }>).find((c) => c.name === name)?.value || undefined;
}

/**
 * Write the browser's jar back, but only one that still holds a session: a jar
 * that lost `sessionid` would log the account out for every later call. A
 * failed write is logged, not thrown, because the op's own outcome (possibly a
 * confirmed write on Instagram) is already true and must reach the caller.
 */
async function saveJar(
  deps: AccountBrowserDeps, tenantId: string, accountId: string, state: StorageState,
  read: (() => Promise<StorageState["cookies"]>) | undefined,
): Promise<void> {
  if (!read) return;
  try {
    const jar = await read();
    if (!cookie({ cookies: jar, origins: [] }, "sessionid")) return;
    await deps.store.refreshSession(tenantId, accountId, { cookies: jar, origins: state.origins });
  } catch (err) {
    console.error(`instagram account ${accountId}: refreshed session not saved`, err);
  }
}

export async function withAccountBrowser<T>(
  deps: AccountBrowserDeps,
  tenantId: string,
  accountId: string,
  op: (page: unknown) => Promise<T>,
  classify: (value: T) => AccountVerdict,
  /**
   * Who the op saw logged in. The username is kept only when that id is this
   * session's own `ds_user_id`, so a confused read cannot rename the account.
   */
  identity?: (value: T) => { igUserId: string; username: string } | null | undefined,
): Promise<AccountBrowserResult<T>> {
  const now = deps.now ?? Date.now;
  const cfg = leaseConfig(deps.env ?? process.env, "instagram");
  const leaser = leaserFor(deps.store);
  const run = async (): Promise<AccountBrowserResult<T>> => {
    const got = await leaser.acquireLease({
      tenantId, platform: "instagram", purpose: deps.purpose ?? "browse", holder: LEASE_HOLDER,
      ttlMs: cfg.ttlMs, now: now(), budget: cfg.budget, accountId,
    });
    if (!got.ok) {
      const retryAfterSec = got.retryAfterMs ? Math.ceil(got.retryAfterMs / 1000) : undefined;
      if (got.reason === "not_found") return { ok: false, code: "ACCOUNT_NOT_FOUND" };
      const code = got.reason === "budget" ? "RATE_LIMITED" : "ACCOUNT_BUSY";
      return { ok: false, code, ...(retryAfterSec ? { retryAfterSec } : {}) };
    }
    const lease = got.lease;
    // Refused before the account was driven: free it and refund the budget unit.
    let outcome: LeaseOutcome = { refund: true };
    const stopHeartbeat = startHeartbeat(leaser, lease, cfg.ttlMs, now);
    try {
      return await asLeased(lease, (o) => { outcome = o; });
    } finally {
      stopHeartbeat();
      await leaser.releaseLease(lease, outcome, now()).catch((err) =>
        console.warn(`[hypercrawl] account ${accountId}: lease release failed`, err));
    }
  };

  const asLeased = async (lease: AccountLease, report: (o: LeaseOutcome) => void): Promise<AccountBrowserResult<T>> => {
    /** Cooldown for a failed op: the base doubles per consecutive strike, never below `floor`. */
    const failCooldown = (floor: number) => Math.max(floor, blockCooldownMs(lease.strikes, cfg.cooldown.baseMs, cfg.cooldown.maxMs));
    const account = await deps.store.get(tenantId, accountId);
    if (!account) return { ok: false, code: "ACCOUNT_NOT_FOUND" };
    if (account.cooldownUntil && account.cooldownUntil > now()) {
      return { ok: false, code: "RATE_LIMITED", retryAfterSec: Math.ceil((account.cooldownUntil - now()) / 1000) };
    }
    if (!account.proxyUrl) return { ok: false, code: "PROXY_ERROR" };
    const state = await deps.store.getSession(tenantId, accountId);
    if (!state || !cookie(state, "sessionid")) return { ok: false, code: "LOGIN_REQUIRED" };

    // lastOkAt is durable and read while the lease is held, so a fresh
    // process/browser cannot erase the gap after the previous successful op.
    const wait = Math.max(0, (account.lastOkAt ?? 0) + IG_OPERATION_GAP_MS - now());
    if (account.lastOkAt !== undefined && wait) return { ok: false, code: "ACCOUNT_BUSY", retryAfterSec: Math.ceil(wait / 1000) };

    const started = now();
    // From here the account is driven: the budget unit is spent.
    // One of the tenant's browser-context slots, taken before the budget unit is spent.
    const releaseSlot = await holdBrowserContext("account", tenantId);
    report({});
    let opened: Awaited<ReturnType<AccountBrowserDeps["open"]>>;
    try {
      const identity = accountBrowserIdentity({
        tenantId, platform: account.platform || "instagram", label: account.label,
        geo: account.proxyGeo ?? null, env: deps.env ?? process.env,
      });
      opened = await deps.open({ proxy: account.proxyUrl, storageState: state, identity });
    } catch (err) {
      releaseSlot();
      throw err;
    }
    const { page, close, cookies } = opened;
    try {
      let value: T;
      try {
        limitInstagramRequestBudget(page as object, IG_READ_BUDGET_MS - (now() - started));
        value = await op(page);
      } catch (err) {
        if (err instanceof InstagramRequestDeferredError) {
          await saveJar(deps, tenantId, accountId, state, cookies);
          return { ok: false, code: "ACCOUNT_BUSY", retryAfterSec: err.retryAfterSec };
        }
        await deps.store.markVerified(tenantId, accountId, { ok: false, now: now(), cooldownMs: ACCOUNT_COOLDOWN_MS });
        throw err;
      }
      const p = page as AccountPage;
      const verdict = classify(value);
      if (verdict !== "rate_limited" && looksLoggedOut(p.url(), await p.content().catch(() => ""))) {
        report({ reauthRequired: true, lastBlockReason: "login-wall" });
        await deps.store.markLoginRequired(tenantId, accountId);
        return { ok: false, code: "LOGIN_REQUIRED" };
      }
      if (verdict === "login") {
        report({ reauthRequired: true, lastBlockReason: "login" });
        await deps.store.markLoginRequired(tenantId, accountId);
        return { ok: true, value };
      }
      const userId = cookie(state, "ds_user_id");
      const seen = identity?.(value);
      // A verification must never certify an identity different from its jar.
      if (identity && verdict === "ok" && (!userId || !seen || seen.igUserId !== userId)) {
        report({ reauthRequired: true, lastBlockReason: "identity-mismatch" });
        await deps.store.markLoginRequired(tenantId, accountId);
        return { ok: false, code: "LOGIN_REQUIRED" };
      }
      const name = seen && userId && seen.igUserId === userId ? seen.username : undefined;
      // A failure is a strike: the next cooldown doubles (capped) until a success resets it.
      report(verdict === "ok"
        ? { strikes: 0, reauthRequired: false, lastBlockReason: null }
        : { strikes: lease.strikes + 1, lastBlockReason: verdict });
      await deps.store.markVerified(tenantId, accountId, {
        ok: verdict === "ok", now: now(), cooldownMs: verdict === "rate_limited"
          ? Math.max(RATE_LIMIT_COOLDOWN_MS, instagramRetryAfterMs(page as object), failCooldown(0))
          : failCooldown(ACCOUNT_COOLDOWN_MS),
        ...(userId ? { platformUserId: userId } : {}), ...(name ? { platformUsername: name } : {}),
      });
      await saveJar(deps, tenantId, accountId, state, cookies);
      return { ok: true, value };
    } finally {
      try { await close(); } finally { releaseSlot(); }
    }
  };

  // A durable (Postgres) lease already excludes every other holder in every process.
  if (hasStoreLeases(deps.store) || !deps.lock) return run();
  const locked = await deps.lock(`instagram-account:${tenantId}:${accountId}`, run);
  return locked.busy ? { ok: false, code: "ACCOUNT_BUSY" } : locked.value;
}

/**
 * The production opener for a pinned account: a headless Puppeteer page through exactly
 * the account's exit (no shared fallback), with its stored session and identity.
 */
export async function openPinnedAccountBrowser(opts: { proxy: string; storageState: StorageState; identity: BrowserIdentity }): Promise<{
  page: unknown; close(): Promise<void>;
}> {
  return withDrivablePage({
    proxy: opts.proxy, backend: "puppeteer", headless: true, storageState: opts.storageState, identity: opts.identity,
  });
}
