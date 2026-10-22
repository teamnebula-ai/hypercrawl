/**
 * How one Instagram write runs as an org's account (design: hyperscale#497,
 * 4.1-4.3). `executor` wraps an action's write in withAccountBrowser and
 * decides what the outcome may claim:
 *
 *  - refused before anything was sent (busy, cooling, logged out, no exit, or
 *    a failure before the write fired): `notAttempted`, so handleAction
 *    releases the Idempotency-Key and a retry can still run;
 *  - a failure after the write fired: UNCERTAIN, never retried for that key;
 *  - a write that completed keeps its outcome even if the page then shows a
 *    login wall (the account is still marked as needing a login).
 *
 * The write calls `fired()` the moment anything that could change Instagram
 * state is sent. Its outcome sets the account's health (healthAfter).
 */

import type { OrgAccount } from "@hypercrawl/registry";
import type { AccountBrowserResult, AccountVerdict } from "./account-browser.js";
import type { ActionExecutor, ActionOutcome, ActionRequest } from "./instagram-actions.js";
import { healthAfter, InstagramRequestDeferredError } from "./instagram-web.js";

export type Browse = <T>(
  tenantId: string, accountId: string, op: (page: unknown) => Promise<T>, classify: (value: T) => AccountVerdict,
) => Promise<AccountBrowserResult<T>>;

export type Write = (page: unknown, action: ActionRequest, fired: () => void, account: OrgAccount) => Promise<ActionOutcome>;

const UNCERTAIN: ActionOutcome = { ok: false, status: "uncertain", code: "UNCERTAIN", retryable: false };
const notAttempted = (code: string, retryAfterSec?: number): ActionOutcome => ({
  ok: false, status: "failed", code, retryable: code === "ACCOUNT_BUSY" || code === "PROXY_ERROR",
  ...(retryAfterSec ? { retryAfterSec } : {}), notAttempted: true,
});

export function executor(browse: Browse, write: Write): ActionExecutor {
  return async (tenantId, account, action) => {
    let fired = false;
    let done: ActionOutcome | undefined;
    const failed = (err: unknown): ActionOutcome => {
      console.error(`instagram ${action.type} as ${account.id}: ${fired ? "no confirmed outcome" : "failed before sending"}`, err);
      return fired ? UNCERTAIN : notAttempted("PROXY_ERROR");
    };
    let res: AccountBrowserResult<ActionOutcome>;
    try {
      res = await browse(tenantId, account.id, async (page) => {
        try {
          done = await write(page, action, () => { fired = true; }, account);
        } catch (err) {
          // The browser wrapper returns local pacing as ACCOUNT_BUSY without
          // touching health. After a write fired it must remain UNCERTAIN.
          if (!fired && err instanceof InstagramRequestDeferredError) throw err;
          done = failed(err);
        }
        return done;
      }, (o) => healthAfter(o.ok ? undefined : o.code));
    } catch (err) {
      return done ?? failed(err);
    }
    if (res.ok) return res.value;
    // The op finished but the page showed a login wall afterwards: the write's
    // own outcome stands. Otherwise nothing ran.
    return done ?? notAttempted(res.code, res.retryAfterSec);
  };
}
