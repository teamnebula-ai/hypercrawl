/**
 * Live check for a login the Collector just pushed.
 *
 * Opens the site with those cookies and refuses the save when the site shows a
 * sign-in page. The browser opener is injected so tests never launch one, and
 * nothing here logs or returns cookie values.
 */

import type { Cookie } from "@hypercrawl/bridge";
import { looksLikeLoginPage } from "./site-seed.js";

export interface LoginCheckPage {
  goto(url: string, opts: { waitUntil: "domcontentloaded"; timeout: number }): Promise<unknown>;
  url(): string;
}

export type SessionVerifyResult = { ok: true } | { ok: false; reason: string };

export async function verifyStoredLogin(
  domain: string,
  cookies: readonly Cookie[],
  open: (storageState: { cookies: Cookie[]; origins: [] }) => Promise<{ page: LoginCheckPage; close: () => Promise<void> }>,
): Promise<SessionVerifyResult> {
  let opened: { page: LoginCheckPage; close: () => Promise<void> };
  try {
    opened = await open({ cookies: [...cookies], origins: [] });
  } catch (err) {
    const message = err instanceof Error ? err.message : "could not open a browser";
    return { ok: false, reason: `verify failed: ${message}` };
  }
  try {
    await opened.page.goto(`https://${domain}/`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    if (looksLikeLoginPage(opened.page.url())) {
      return {
        ok: false,
        reason: `${domain} is not signed in (the server opened a sign-in page). Nothing was saved.`,
      };
    }
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : "the sign-in check failed";
    return { ok: false, reason: `verify failed: ${message}` };
  } finally {
    await opened.close().catch(() => {});
  }
}
