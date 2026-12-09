/**
 * Production opener for a Collector save's sign-in check.
 *
 * Uses the server's normal browser egress. It does not choose a proxy of its
 * own. The check reports only whether the site showed a sign-in page.
 */

import { withDrivablePage } from "@hypercrawl/core";
import type { Cookie } from "@hypercrawl/bridge";
import { verifyStoredLogin, type LoginCheckPage } from "@hypercrawl/mcp-server";

export function verifyImportedLogin(domain: string, cookies: Cookie[]) {
  return verifyStoredLogin(domain, cookies, async (storageState) => {
    const opened = await withDrivablePage({ headless: true, storageState, backend: "puppeteer" });
    return { page: opened.page as LoginCheckPage, close: () => opened.close() };
  });
}
