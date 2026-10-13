/**
 * An account's sticky exit URL carries the proxy's username and password, so it
 * is stored the way the session is (crypto.ts: AES-256-GCM, SESSION_ENC_KEY),
 * in `platform_accounts.proxy_url_encrypted`. The blob is bound to the tenant
 * AND the row id: copied onto another row, or read under another tenant, it
 * fails to decrypt instead of handing out someone else's exit.
 */

import { and, eq, isNotNull } from "drizzle-orm";
import { platformAccounts, type Db } from "@hypercrawl/db";
import { decrypt, encrypt, loadKey } from "./crypto.js";

const aad = (tenantId: string, id: string): Buffer =>
  Buffer.from(`platform_accounts.proxy_url:${tenantId}:${id}`, "utf8");

export function encryptProxyUrl(tenantId: string, id: string, proxyUrl: string): Buffer {
  return encrypt(Buffer.from(proxyUrl, "utf8"), loadKey(), aad(tenantId, id));
}

/** Throws (naming the account, never the exit) when the blob is not this row's. */
export function decryptProxyUrl(tenantId: string, id: string, blob: Buffer): string {
  try {
    return decrypt(blob, loadKey(), aad(tenantId, id)).toString("utf8");
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("SESSION_ENC_KEY")) throw err;
    throw new Error(`account ${id}: its pinned exit does not decrypt for this tenant and row`);
  }
}

/**
 * Move every plaintext `proxy_url` into `proxy_url_encrypted` and null the
 * plaintext, one row per UPDATE. Safe to rerun: a moved row has no plaintext
 * left, so a second run finds nothing. A row whose plaintext changed between the
 * read and the write is skipped and picked up by the next run. Returns rows moved.
 */
export async function backfillProxyUrlEncryption(db: Db): Promise<number> {
  const rows = await db
    .select({ id: platformAccounts.id, tenantId: platformAccounts.tenantId, proxyUrl: platformAccounts.proxyUrl })
    .from(platformAccounts)
    .where(isNotNull(platformAccounts.proxyUrl));
  let moved = 0;
  for (const row of rows) {
    if (row.proxyUrl === null) continue;
    const done = await db
      .update(platformAccounts)
      .set({ proxyUrlEncrypted: encryptProxyUrl(row.tenantId, row.id, row.proxyUrl), proxyUrl: null })
      .where(and(
        eq(platformAccounts.tenantId, row.tenantId),
        eq(platformAccounts.id, row.id),
        eq(platformAccounts.proxyUrl, row.proxyUrl),
      ))
      .returning({ id: platformAccounts.id });
    moved += done.length;
  }
  return moved;
}

const backfilled = new WeakMap<Db, Promise<number>>();

/**
 * Run the backfill once per process and database before the first read of an exit, so
 * an account still holding plaintext is never read as unpinned (and handed a new exit).
 * A failure is not remembered: that read fails loudly and the next one tries again.
 */
export function ensureProxyUrlsEncrypted(db: Db): Promise<number> {
  let done = backfilled.get(db);
  if (!done) {
    done = backfillProxyUrlEncryption(db);
    backfilled.set(db, done);
    done.catch(() => backfilled.delete(db));
  }
  return done;
}
