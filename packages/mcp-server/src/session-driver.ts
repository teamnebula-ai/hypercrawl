/**
 * The driver for pages an agent acts on (hypercrawl_session / act, apply, the LinkedIn
 * profile session): the human pacer from @hypercrawl/browser, set by HYPERCRAWL_HUMANIZE
 * (default auto: fast for anonymous actions, careful for account-bound pages and commits,
 * safe on HYPERCRAWL_HUMANIZE_SAFE_HOSTS accounts, FULL_HOSTS and after friction). Read
 * paths keep the unpaced driver. Pass `account` only for an account-bound page with an
 * account key: daily caps and quiet hours apply to accounts, never to a generic agent
 * session. A page opened with a saved session passes `accountBound` instead (paced as an
 * account, no caps).
 */
import { randomUUID } from "node:crypto";
import { createActDriver, type AriaCapablePage } from "@hypercrawl/browser";

export function sessionDriver(
  page: AriaCapablePage,
  opts: { account?: string; session?: string; accountBound?: boolean } = {},
): ReturnType<typeof createActDriver> {
  return createActDriver(page, {
    ...(opts.account !== undefined ? { account: opts.account } : {}),
    ...(opts.accountBound === true ? { accountBound: true } : {}),
    session: opts.session ?? randomUUID(),
  });
}
