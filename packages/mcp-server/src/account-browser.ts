/**
 * Open a browser AS one named org-dedicated account (design: hyperscale#497,
 * section 4.3). Unlike the pool captures in account-capture.ts there is no
 * choice of account and no fallback: it is this account, through this
 * account's own exit, logged in, or it is a coded refusal.
 *
 *  - one call per account at a time (a Postgres advisory lock): ACCOUNT_BUSY
 *  - no stored session, or a page that shows Instagram's login links: LOGIN_REQUIRED
 *  - no pinned exit: PROXY_ERROR (never the shared crawling exit)
 *  - inside a cooldown: RATE_LIMITED with retryAfterSec
 *
 * After the op it writes health back: `classify` says ok (healthy) or soft
 * (cooling), and a login wall marks the account as needing a new login.
 */

import type { OrgAccount, StorageState } from "@hypercrawl/registry";

export type AccountBrowserCode = "ACCOUNT_BUSY" | "ACCOUNT_NOT_FOUND" | "LOGIN_REQUIRED" | "PROXY_ERROR" | "RATE_LIMITED";
export type AccountBrowserResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: AccountBrowserCode; retryAfterSec?: number };

export interface AccountPage {
  url(): string;
  content(): Promise<string>;
}

export interface AccountBrowserDeps {
  store: {
    get(tenantId: string, id: string): Promise<OrgAccount | null>;
    getSession(tenantId: string, id: string): Promise<StorageState | null>;
    markVerified(tenantId: string, id: string, v: { ok: boolean; now: number; cooldownMs: number; platformUserId?: string }): Promise<void>;
    markLoginRequired(tenantId: string, id: string): Promise<void>;
  };
  /** Run fn while holding `key`; `{ busy: true }` when another holder has it. */
  lock<T>(key: string, fn: () => Promise<T>): Promise<{ busy: true } | { busy: false; value: T }>;
  /** Open a stealth browser with exactly this proxy and storageState. */
  open(opts: { proxy: string; storageState: StorageState }): Promise<{ page: unknown; close(): Promise<void> }>;
  now?: () => number;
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

export async function withAccountBrowser<T>(
  deps: AccountBrowserDeps,
  tenantId: string,
  accountId: string,
  op: (page: unknown) => Promise<T>,
  classify: (value: T) => "ok" | "soft",
): Promise<AccountBrowserResult<T>> {
  const now = deps.now ?? Date.now;
  const locked = await deps.lock(`instagram-account:${tenantId}:${accountId}`, async (): Promise<AccountBrowserResult<T>> => {
    const account = await deps.store.get(tenantId, accountId);
    if (!account) return { ok: false, code: "ACCOUNT_NOT_FOUND" };
    if (account.cooldownUntil && account.cooldownUntil > now()) {
      return { ok: false, code: "RATE_LIMITED", retryAfterSec: Math.ceil((account.cooldownUntil - now()) / 1000) };
    }
    if (!account.proxyUrl) return { ok: false, code: "PROXY_ERROR" };
    const state = await deps.store.getSession(tenantId, accountId);
    if (!state || !cookie(state, "sessionid")) return { ok: false, code: "LOGIN_REQUIRED" };

    const { page, close } = await deps.open({ proxy: account.proxyUrl, storageState: state });
    try {
      let value: T;
      try {
        value = await op(page);
      } catch (err) {
        await deps.store.markVerified(tenantId, accountId, { ok: false, now: now(), cooldownMs: ACCOUNT_COOLDOWN_MS });
        throw err;
      }
      const p = page as AccountPage;
      if (looksLoggedOut(p.url(), await p.content().catch(() => ""))) {
        await deps.store.markLoginRequired(tenantId, accountId);
        return { ok: false, code: "LOGIN_REQUIRED" };
      }
      const userId = cookie(state, "ds_user_id");
      await deps.store.markVerified(tenantId, accountId, {
        ok: classify(value) === "ok", now: now(), cooldownMs: ACCOUNT_COOLDOWN_MS, ...(userId ? { platformUserId: userId } : {}),
      });
      return { ok: true, value };
    } finally {
      await close();
    }
  });
  return locked.busy ? { ok: false, code: "ACCOUNT_BUSY" } : locked.value;
}
