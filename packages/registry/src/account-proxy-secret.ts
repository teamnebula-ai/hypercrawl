/**
 * An account's sticky exit URL carries the proxy's username and password, so it
 * is stored the way the session is (crypto.ts: AES-256-GCM, SESSION_ENC_KEY),
 * in `platform_accounts.proxy_url_encrypted`. The blob is bound to the tenant
 * AND the row id: copied onto another row, or read under another tenant, it
 * fails to decrypt instead of handing out someone else's exit.
 */

import { and, eq, getTableColumns, isNotNull } from "@hypercrawl/db/orm";
import { platformAccounts, type Db, type PlatformAccountRow } from "@hypercrawl/db";
import { open, seal, type SecretBinding } from "./crypto.js";

/** v1 AAD for the exit, still accepted on read. */
const legacyAad = (tenantId: string, id: string): string => `platform_accounts.proxy_url:${tenantId}:${id}`;

export const proxyUrlBinding = (tenantId: string, id: string): SecretBinding =>
  ({ purpose: "platform_accounts.proxy_url", tenantId, recordId: id });
export const accountStateBinding = (tenantId: string, id: string): SecretBinding =>
  ({ purpose: "platform_accounts.storage_state", tenantId, recordId: id });
/** v1 account states: pool rows had no AAD, org rows used the row id. */
export const accountStateLegacyAad = (id: string): Array<string | undefined> => [undefined, id];

/**
 * Every platform_accounts column the RLS-bound app role may read: all but the
 * legacy plaintext `proxy_url`, which only the service backfill touches.
 */
const { proxyUrl: _legacyPlaintext, ...readableColumns } = getTableColumns(platformAccounts);
export const accountColumns = readableColumns;
export type AccountRow = Omit<PlatformAccountRow, "proxyUrl">;

export function encryptProxyUrl(tenantId: string, id: string, proxyUrl: string): Buffer {
  return seal(Buffer.from(proxyUrl, "utf8"), proxyUrlBinding(tenantId, id));
}

/** Throws (naming the account, never the exit) when the blob is not this row's. */
export function decryptProxyUrl(tenantId: string, id: string, blob: Buffer): string {
  try {
    return open(blob, proxyUrlBinding(tenantId, id), [legacyAad(tenantId, id)]).toString("utf8");
  } catch (err) {
    if (err instanceof Error && /SESSION_ENC_KEY|HYPERCRAWL_ENC_KEYS/.test(err.message) && !err.message.includes("key id")) throw err;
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
 * Cross-tenant maintenance: callers pass the SERVICE client (the app role cannot
 * read the legacy plaintext column).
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
