/**
 * Re-encrypt every stored credential under the keyring's CURRENT key (v2 blobs,
 * AAD bound to tenant + record), or, for a rollback, back to the legacy v1 format
 * the previous release reads.
 *
 * Covers sessions.storage_state_encrypted, platform_accounts.storage_state_encrypted
 * and .proxy_url_encrypted (plus any leftover plaintext proxy_url), and
 * webhooks.secret (legacy plaintext included). Cross-tenant maintenance: it runs
 * on the SERVICE client. Each row is rewritten with a compare-and-swap on its old
 * value, so a concurrent write wins and the row is picked up by the next run.
 * Safe to re-run; a row that does not decrypt is counted and left untouched.
 */

import { and, eq } from "@hypercrawl/db/orm";
import { platformAccounts, sessions, webhooks, type Db } from "@hypercrawl/db";
import {
  encrypt, isCurrentBlob, isCurrentText, loadKeyring, open, openText, parseKey, seal, sealText,
} from "./crypto.js";
import {
  accountStateBinding, accountStateLegacyAad, backfillProxyUrlEncryption, proxyUrlBinding,
} from "./account-proxy-secret.js";
import { sessionBinding, SESSION_LEGACY_AAD } from "./sessions.js";
import { webhookSecretBinding } from "./webhooks.js";

export interface ReencryptCounts { scanned: number; rewritten: number; failed: number }
export interface ReencryptReport {
  sessions: ReencryptCounts;
  accountStates: ReencryptCounts;
  accountProxies: ReencryptCounts;
  webhookSecrets: ReencryptCounts;
  plaintextProxiesMoved: number;
}

export interface ReencryptOptions {
  /** Count what would change without writing. */
  dryRun?: boolean;
  /** Write the legacy v1 format (SESSION_ENC_KEY, old AAD, plaintext webhook secrets) for a rollback. */
  toLegacy?: boolean;
}

const counts = (): ReencryptCounts => ({ scanned: 0, rewritten: 0, failed: 0 });
const proxyLegacyAad = (tenantId: string, id: string) => `platform_accounts.proxy_url:${tenantId}:${id}`;

export async function reencryptAll(db: Db, opts: ReencryptOptions = {}): Promise<ReencryptReport> {
  // Keys come from the process environment (HYPERCRAWL_ENC_KEYS / SESSION_ENC_KEY).
  const ring = loadKeyring();
  const legacyKey = opts.toLegacy ? parseKey(process.env.SESSION_ENC_KEY, "SESSION_ENC_KEY") : undefined;
  const report: ReencryptReport = {
    sessions: counts(), accountStates: counts(), accountProxies: counts(), webhookSecrets: counts(), plaintextProxiesMoved: 0,
  };
  const v1 = (plain: Buffer, aad?: string) => encrypt(plain, legacyKey!, aad === undefined ? undefined : Buffer.from(aad));

  if (!opts.dryRun && !opts.toLegacy) report.plaintextProxiesMoved = await backfillProxyUrlEncryption(db);

  // sessions
  const sessionRows = await db.select({
    id: sessions.id, tenantId: sessions.tenantId, domain: sessions.domain, account: sessions.account, blob: sessions.storageStateEncrypted,
  }).from(sessions);
  for (const row of sessionRows) {
    report.sessions.scanned += 1;
    if (!opts.toLegacy && isCurrentBlob(row.blob, ring)) continue;
    const binding = sessionBinding(row.tenantId, row.domain, row.account);
    let next: Buffer;
    try {
      const plain = open(row.blob, binding, SESSION_LEGACY_AAD, ring);
      next = opts.toLegacy ? v1(plain) : seal(plain, binding, ring);
    } catch { report.sessions.failed += 1; continue; }
    if (opts.dryRun) { report.sessions.rewritten += 1; continue; }
    const done = await db.update(sessions).set({ storageStateEncrypted: next })
      .where(and(eq(sessions.id, row.id), eq(sessions.storageStateEncrypted, row.blob))).returning({ id: sessions.id });
    report.sessions.rewritten += done.length;
  }

  // platform_accounts: storage state and pinned exit
  const accountRows = await db.select({
    id: platformAccounts.id, tenantId: platformAccounts.tenantId, externalOrgId: platformAccounts.externalOrgId,
    state: platformAccounts.storageStateEncrypted, proxy: platformAccounts.proxyUrlEncrypted,
  }).from(platformAccounts);
  for (const row of accountRows) {
    report.accountStates.scanned += 1;
    if (opts.toLegacy || !isCurrentBlob(row.state, ring)) {
      const binding = accountStateBinding(row.tenantId, row.id);
      try {
        const plain = open(row.state, binding, accountStateLegacyAad(row.id), ring);
        // v1: org-dedicated rows were bound to their id, pool rows had no AAD.
        const next = opts.toLegacy ? v1(plain, row.externalOrgId ? row.id : undefined) : seal(plain, binding, ring);
        if (opts.dryRun) report.accountStates.rewritten += 1;
        else {
          const done = await db.update(platformAccounts).set({ storageStateEncrypted: next })
            .where(and(eq(platformAccounts.id, row.id), eq(platformAccounts.storageStateEncrypted, row.state)))
            .returning({ id: platformAccounts.id });
          report.accountStates.rewritten += done.length;
        }
      } catch { report.accountStates.failed += 1; }
    }
    if (!row.proxy) continue;
    report.accountProxies.scanned += 1;
    if (!opts.toLegacy && isCurrentBlob(row.proxy, ring)) continue;
    const binding = proxyUrlBinding(row.tenantId, row.id);
    try {
      const plain = open(row.proxy, binding, [proxyLegacyAad(row.tenantId, row.id)], ring);
      const next = opts.toLegacy ? v1(plain, proxyLegacyAad(row.tenantId, row.id)) : seal(plain, binding, ring);
      if (opts.dryRun) { report.accountProxies.rewritten += 1; continue; }
      const done = await db.update(platformAccounts).set({ proxyUrlEncrypted: next })
        .where(and(eq(platformAccounts.id, row.id), eq(platformAccounts.proxyUrlEncrypted, row.proxy)))
        .returning({ id: platformAccounts.id });
      report.accountProxies.rewritten += done.length;
    } catch { report.accountProxies.failed += 1; }
  }

  // webhooks.secret
  const hookRows = await db.select({ id: webhooks.id, tenantId: webhooks.tenantId, secret: webhooks.secret }).from(webhooks);
  for (const row of hookRows) {
    report.webhookSecrets.scanned += 1;
    if (!opts.toLegacy && isCurrentText(row.secret, ring)) continue;
    if (opts.toLegacy && !row.secret.startsWith("hcenc:")) continue;
    const binding = webhookSecretBinding(row.tenantId, row.id);
    let next: string;
    try {
      const plain = openText(row.secret, binding);
      next = opts.toLegacy ? plain : sealText(plain, binding);
    } catch { report.webhookSecrets.failed += 1; continue; }
    if (opts.dryRun) { report.webhookSecrets.rewritten += 1; continue; }
    const done = await db.update(webhooks).set({ secret: next })
      .where(and(eq(webhooks.id, row.id), eq(webhooks.secret, row.secret))).returning({ id: webhooks.id });
    report.webhookSecrets.rewritten += done.length;
  }
  return report;
}
