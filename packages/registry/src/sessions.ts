/**
 * Encrypted per-tenant session store.
 *
 * A "session" is a Playwright storageState (cookies + origins) captured for an
 * authenticated domain. It is persisted ENCRYPTED at rest — AES-256-GCM with a
 * key supplied out-of-band via SESSION_ENC_KEY — one row per (tenant_id, domain).
 *
 * On-disk layout of sessions.storage_state_encrypted (a bytea / Buffer):
 *
 *   [ 12-byte IV ][ 16-byte GCM auth tag ][ ciphertext … ]
 *
 * The plaintext is the JSON-serialized StorageState. The encryption key never
 * touches the database — RLS additionally REVOKEs the app role's read of this
 * column, so even within a tenant the ciphertext is service-role-only.
 *
 * Backed by @hypercrawl/db's SERVICE client (BYPASSRLS); tenant isolation is
 * enforced in code by filtering tenant_id explicitly.
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { normalizeHost, sessionDomainCandidates } from "./session-domains.js";
import { and, eq } from "drizzle-orm";
import { getDb, sessions, type Db } from "@hypercrawl/db";

const IV_LEN = 12; // GCM standard nonce length
const TAG_LEN = 16; // GCM auth tag length

/** Structural Playwright storageState — defined locally so the registry never
 *  depends on cli/core for the session shape. */
export interface StorageState {
  cookies: unknown[];
  origins: unknown[];
}

/**
 * Resolve the 32-byte AES key from SESSION_ENC_KEY (hex or base64).
 * Throws a clear error WHEN USED if the var is missing or not 32 bytes — never
 * at import, so packages that merely re-export this module stay importable.
 */
function loadKey(): Buffer {
  const raw = process.env.SESSION_ENC_KEY;
  if (!raw) {
    throw new Error(
      "SESSION_ENC_KEY environment variable is required to read/write encrypted sessions",
    );
  }
  let key: Buffer;
  // Prefer hex (64 chars) when it parses cleanly; otherwise fall back to base64.
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    key = Buffer.from(raw, "hex");
  } else {
    key = Buffer.from(raw, "base64");
  }
  if (key.length !== 32) {
    throw new Error(
      `SESSION_ENC_KEY must decode to 32 bytes (got ${key.length}); ` +
        "provide a 64-char hex or base64 string for a 256-bit key",
    );
  }
  return key;
}

function encrypt(plaintext: Buffer, key: Buffer): Buffer {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]);
}

function decrypt(blob: Buffer, key: Buffer): Buffer {
  if (blob.length < IV_LEN + TAG_LEN) {
    throw new Error("encrypted session blob is too short to be valid");
  }
  const iv = blob.subarray(0, IV_LEN);
  const tag = blob.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const ciphertext = blob.subarray(IV_LEN + TAG_LEN);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export class SessionStore {
  private _db: Db | undefined;

  /**
   * @param db Service-role drizzle client (BYPASSRLS). When omitted, the lazy
   *   service client (getDb()) is resolved on FIRST METHOD CALL — never at
   *   construction. Tests inject a client bound to an ephemeral Postgres.
   */
  constructor(db?: Db) {
    this._db = db;
  }

  private get db(): Db {
    if (!this._db) this._db = getDb();
    return this._db;
  }

  /** Read + decrypt the session for (tenant, domain); null when none stored. */
  async getSession(tenantId: string, domain: string): Promise<StorageState | null> {
    // Exact host first, then each parent. An exact-only match meant a session
    // captured for `linkedin.com` did not serve `www.linkedin.com`: the lookup
    // returned null, the context opened unauthenticated, and the run ended on
    // an authwall with nothing logged — indistinguishable from an expired
    // login, so the obvious fix (re-capture) did not help.
    for (const candidate of sessionDomainCandidates(domain)) {
      const rows = await this.db
        .select({ blob: sessions.storageStateEncrypted })
        .from(sessions)
        .where(and(eq(sessions.tenantId, tenantId), eq(sessions.domain, candidate)))
        .limit(1);
      const row = rows[0];
      if (!row) continue;
      const key = loadKey();
      const plaintext = decrypt(row.blob, key);
      return JSON.parse(plaintext.toString("utf8")) as StorageState;
    }
    return null;
  }

  /**
   * List stored sessions for a tenant (metadata only — never the ciphertext).
   * Ordered by domain for a stable listing.
   */
  async listSessions(tenantId: string): Promise<Array<{ domain: string; updatedAt: Date }>> {
    const rows = await this.db
      .select({ domain: sessions.domain, updatedAt: sessions.updatedAt })
      .from(sessions)
      .where(eq(sessions.tenantId, tenantId))
      .orderBy(sessions.domain);
    return rows;
  }

  /** Encrypt + upsert the session for (tenant, domain). */
  async putSession(
    tenantId: string,
    domain: string,
    state: StorageState,
    createdBy?: string,
  ): Promise<void> {
    const key = loadKey();
    const blob = encrypt(Buffer.from(JSON.stringify(state), "utf8"), key);
    // Store under the normalized host so the lookup candidate walk (which
    // normalizes first) can always find what was saved — "WWW.X.com" or a
    // host:port must not create an unreachable row.
    await this.db
      .insert(sessions)
      .values({
        tenantId,
        domain: normalizeHost(domain),
        storageStateEncrypted: blob,
        ...(createdBy ? { createdBy } : {}),
      })
      .onConflictDoUpdate({
        target: [sessions.tenantId, sessions.domain],
        set: {
          storageStateEncrypted: blob,
          updatedAt: new Date(),
          ...(createdBy ? { createdBy } : {}),
        },
      });
  }
}

/** Module-level convenience wrappers over a default-wired SessionStore. */
const _defaultStore = (): SessionStore => new SessionStore();

export function getSession(tenantId: string, domain: string): Promise<StorageState | null> {
  return _defaultStore().getSession(tenantId, domain);
}

export function putSession(
  tenantId: string,
  domain: string,
  state: StorageState,
  createdBy?: string,
): Promise<void> {
  return _defaultStore().putSession(tenantId, domain, state, createdBy);
}

export function listSessions(tenantId: string): Promise<Array<{ domain: string; updatedAt: Date }>> {
  return _defaultStore().listSessions(tenantId);
}
