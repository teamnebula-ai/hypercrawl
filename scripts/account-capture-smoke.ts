/**
 * Manual smoke (NOT CI): live native extraction through the AccountPool — the
 * authenticated Path-B path for the login-walled platforms (Instagram, X,
 * Facebook, LinkedIn). Exercises the WHOLE injection chain: select a pooled
 * account, seed the stealth browser with its encrypted storageState, pin its
 * sticky exit, capture, and write the health transition back.
 *
 * Prereqs (all real):
 *   - DATABASE_URL           Postgres with the platform_accounts table
 *   - SESSION_ENC_KEY        the AES key the account's storageState was sealed with
 *   - HYPERCRAWL_TENANT_ID   tenant that owns the account (default "local")
 *   - a saved logged-in account for the platform (via hypercrawl_auth_save)
 *   - HYPERCRAWL_NATIVE_PROXY optional; the account's own sticky exit wins if set
 *
 *   DATABASE_URL=... SESSION_ENC_KEY=... HYPERCRAWL_TENANT_ID=local \
 *     npx tsx scripts/account-capture-smoke.ts <url>
 *
 * e.g. ... scripts/account-capture-smoke.ts https://www.instagram.com/nasa/
 */

import { AccountStore } from "@hypercrawl/registry";
import { platformFetchDefault } from "@hypercrawl/platforms";
import { buildAccountCaptures } from "../packages/mcp-server/src/account-capture.js";

const url = process.argv[2];
if (!url) {
  console.error("Usage: account-capture-smoke.ts <url>   (a profile/page URL to extract)");
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error("Set DATABASE_URL (the account pool lives in Postgres).");
  process.exit(1);
}

const tenantId = process.env.HYPERCRAWL_TENANT_ID ?? "local";
const store = new AccountStore();
const { browserCapture, browserCaptureAll, browserRenderHtml } = buildAccountCaptures(
  { env: process.env, store, tenantId },
  {},
);

const res = await platformFetchDefault(url, { browserCapture, browserCaptureAll, browserRenderHtml });
const records = res?.records ?? [];
console.log(
  JSON.stringify(
    {
      url,
      tenantId,
      engine: res?.engine ?? null,
      kind: res?.kind ?? null,
      count: records.length,
      sample: records[0]
        ? { id: records[0].id, url: records[0].url, fields: records[0].fields }
        : null,
    },
    null,
    2,
  ),
);
process.exit(0);
