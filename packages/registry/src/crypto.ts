/**
 * At-rest encryption for credential blobs (authed sessions, pooled account
 * states, pinned proxy exits, webhook signing secrets).
 *
 * AES-256-GCM (AEAD). Keys come from the environment and never touch the DB.
 *
 * KEYRING
 *   HYPERCRAWL_ENC_KEYS = "<kid>:<key>,<kid>:<key>,..."   first entry encrypts,
 *                                                         every entry decrypts
 *   SESSION_ENC_KEY     = "<key>"   legacy single key, always key id "k0". Alone,
 *                                   it is the ring; next to HYPERCRAWL_ENC_KEYS
 *                                   it stays readable (decrypt only, unless
 *                                   listed first as k0).
 *   A key is 64 hex chars or base64 of 32 bytes; a kid is [A-Za-z0-9_-]{1,32}.
 *   Rotation: prepend a new kid, deploy, run `npm run db:reencrypt`
 *   (packages/db/scripts/reencrypt.ts), then drop the old kid.
 *
 * BLOB FORMAT (v2)
 *   "HCE2" | kid length (1 byte) | kid | 12-byte IV | 16-byte tag | ciphertext
 *   AAD = JSON ["hypercrawl:v2", kid, purpose, tenantId, recordId]
 *   so a blob decrypts only for the tenant and record (and purpose) it was
 *   written for: copied to another row or tenant it fails instead of logging in
 *   as someone else. The kid is authenticated too.
 *
 * LEGACY FORMAT (v1, still readable)
 *   IV | tag | ciphertext with the old per-call AAD (none, the row id, or the
 *   proxy-url string). Readers pass those legacy AADs; the re-encrypt script
 *   upgrades rows to v2.
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const IV_LEN = 12; // GCM standard nonce length
const TAG_LEN = 16; // GCM auth tag length
const MAGIC = Buffer.from("HCE2", "latin1");
const TEXT_PREFIX = "hcenc:";
const KID_RE = /^[A-Za-z0-9_-]{1,32}$/;

type Env = Record<string, string | undefined>;

/** Where a secret belongs. Every field is part of the AEAD additional data. */
export interface SecretBinding {
  /** Column the secret lives in, e.g. "sessions.storage_state". */
  purpose: string;
  tenantId: string;
  /** Stable record identity (row id, or the natural key for upserted rows). */
  recordId: string;
}

export interface KeyringEntry { kid: string; key: Buffer }
export interface Keyring { current: KeyringEntry; entries: KeyringEntry[] }

/**
 * Resolve the 32-byte AES key from SESSION_ENC_KEY (hex or base64).
 * Throws a clear error WHEN USED if the var is missing or not 32 bytes — never
 * at import, so packages that merely re-export this module stay importable.
 */
export function loadKey(): Buffer {
  return parseKey(process.env.SESSION_ENC_KEY, "SESSION_ENC_KEY");
}

/**
 * Decode a 256-bit key given as 64-char hex or base64. `name` labels the error,
 * so a tool holding two keys (the Cloud Run merge) says which one is wrong.
 */
export function parseKey(raw: string | undefined, name: string): Buffer {
  if (!raw) {
    throw new Error(
      `${name} environment variable is required to read/write encrypted sessions`,
    );
  }
  // Prefer hex (64 chars) when it parses cleanly; otherwise fall back to base64.
  const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) {
    throw new Error(
      `${name} must decode to 32 bytes (got ${key.length}); ` +
        "provide a 64-char hex or base64 string for a 256-bit key",
    );
  }
  return key;
}

let cached: { sig: string; ring: Keyring } | undefined;

/** Parse the keyring from the environment (memoized per env value). */
export function loadKeyring(env: Env = process.env): Keyring {
  const sig = `${env.HYPERCRAWL_ENC_KEYS ?? ""}\0${env.SESSION_ENC_KEY ?? ""}`;
  if (cached?.sig === sig) return cached.ring;
  const entries: KeyringEntry[] = [];
  const list = (env.HYPERCRAWL_ENC_KEYS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const item of list) {
    const at = item.indexOf(":");
    const kid = at > 0 ? item.slice(0, at) : "";
    if (!KID_RE.test(kid)) throw new Error("HYPERCRAWL_ENC_KEYS entries must be <kid>:<key> with kid [A-Za-z0-9_-]{1,32}");
    if (entries.some((e) => e.kid === kid)) throw new Error(`HYPERCRAWL_ENC_KEYS repeats key id ${kid}`);
    entries.push({ kid, key: parseKey(item.slice(at + 1), `HYPERCRAWL_ENC_KEYS[${kid}]`) });
  }
  if (env.SESSION_ENC_KEY) {
    // SESSION_ENC_KEY is ALWAYS key id "k0", so blobs it sealed stay addressable
    // after HYPERCRAWL_ENC_KEYS is introduced in front of it.
    const legacy = parseKey(env.SESSION_ENC_KEY, "SESSION_ENC_KEY");
    const k0 = entries.find((e) => e.kid === "k0");
    if (k0 && !k0.key.equals(legacy)) throw new Error("HYPERCRAWL_ENC_KEYS key id k0 is reserved for SESSION_ENC_KEY and must match it");
    if (!k0) entries.push({ kid: "k0", key: legacy });
  }
  if (entries.length === 0) {
    throw new Error("HYPERCRAWL_ENC_KEYS or SESSION_ENC_KEY environment variable is required to read/write encrypted credentials");
  }
  const ring = { current: entries[0]!, entries };
  cached = { sig, ring };
  return ring;
}

/**
 * Legacy v1 primitive. `aad` binds a blob to its owner (for example the account
 * id): the same ciphertext copied onto another row then fails to decrypt.
 */
export function encrypt(plaintext: Buffer, key: Buffer, aad?: Buffer): Buffer {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (aad) cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]);
}

export function decrypt(blob: Buffer, key: Buffer, aad?: Buffer): Buffer {
  if (blob.length < IV_LEN + TAG_LEN) {
    throw new Error("encrypted blob is too short to be valid");
  }
  const iv = blob.subarray(0, IV_LEN);
  const tag = blob.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const ciphertext = blob.subarray(IV_LEN + TAG_LEN);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  if (aad) decipher.setAAD(aad);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** Legacy v1 JSON helpers (single SESSION_ENC_KEY, caller-chosen AAD). */
export function encryptJson(value: unknown, aad?: string): Buffer {
  return encrypt(Buffer.from(JSON.stringify(value), "utf8"), loadKey(), aad ? Buffer.from(aad) : undefined);
}

export function decryptJson<T>(blob: Buffer, aad?: string): T {
  return JSON.parse(decrypt(blob, loadKey(), aad ? Buffer.from(aad) : undefined).toString("utf8")) as T;
}

function bindingAad(kid: string, b: SecretBinding): Buffer {
  if (!b.purpose || !b.tenantId || !b.recordId) throw new Error("secret binding needs purpose, tenantId and recordId");
  return Buffer.from(JSON.stringify(["hypercrawl:v2", kid, b.purpose, b.tenantId, b.recordId]), "utf8");
}

function parseV2(blob: Buffer): { kid: string; body: Buffer } | null {
  if (blob.length < MAGIC.length + 1 || !blob.subarray(0, MAGIC.length).equals(MAGIC)) return null;
  const len = blob[MAGIC.length]!;
  const start = MAGIC.length + 1;
  if (len < 1 || blob.length < start + len + IV_LEN + TAG_LEN) return null;
  const kid = blob.subarray(start, start + len).toString("latin1");
  if (!KID_RE.test(kid)) return null;
  return { kid, body: blob.subarray(start + len) };
}

/** Encrypt bytes for one tenant record with the keyring's current key (v2). */
export function seal(plaintext: Buffer, binding: SecretBinding, ring: Keyring = loadKeyring()): Buffer {
  const { kid, key } = ring.current;
  const kidBytes = Buffer.from(kid, "latin1");
  return Buffer.concat([MAGIC, Buffer.from([kidBytes.length]), kidBytes, encrypt(plaintext, key, bindingAad(kid, binding))]);
}

/**
 * Decrypt a v2 blob for its binding, or a legacy v1 blob with one of the
 * `legacyAad` values (undefined = no AAD). Throws when nothing authenticates.
 */
export function open(
  blob: Buffer, binding: SecretBinding, legacyAad: Array<string | undefined> = [], ring: Keyring = loadKeyring(),
): Buffer {
  const v2 = parseV2(blob);
  if (v2) {
    const entry = ring.entries.find((e) => e.kid === v2.kid);
    if (entry) {
      try { return decrypt(v2.body, entry.key, bindingAad(v2.kid, binding)); }
      catch (err) { if (legacyAad.length === 0) throw err; }
    } else if (legacyAad.length === 0) {
      throw new Error(`encrypted credential uses key id ${v2.kid}, which is not in HYPERCRAWL_ENC_KEYS`);
    }
  }
  let last: unknown = new Error("encrypted credential does not decrypt for this tenant and record");
  for (const { key } of ring.entries) {
    for (const aad of legacyAad) {
      try { return decrypt(blob, key, aad === undefined ? undefined : Buffer.from(aad)); }
      catch (err) { last = err; }
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

export function sealJson(value: unknown, binding: SecretBinding): Buffer {
  return seal(Buffer.from(JSON.stringify(value), "utf8"), binding);
}

export function openJson<T>(blob: Buffer, binding: SecretBinding, legacyAad: Array<string | undefined> = []): T {
  return JSON.parse(open(blob, binding, legacyAad).toString("utf8")) as T;
}

/** Encrypt a string for a text column: "hcenc:" + base64(v2 blob). */
export function sealText(value: string, binding: SecretBinding): string {
  return TEXT_PREFIX + seal(Buffer.from(value, "utf8"), binding).toString("base64");
}

/** Decrypt a sealed text column. A value without the prefix is legacy plaintext and returned as-is. */
export function openText(value: string, binding: SecretBinding): string {
  if (!value.startsWith(TEXT_PREFIX)) return value;
  return open(Buffer.from(value.slice(TEXT_PREFIX.length), "base64"), binding).toString("utf8");
}

/** True when a blob is already v2 under the keyring's current key (nothing to rotate). */
export function isCurrentBlob(blob: Buffer, ring: Keyring = loadKeyring()): boolean {
  return parseV2(blob)?.kid === ring.current.kid;
}

export function isCurrentText(value: string, ring: Keyring = loadKeyring()): boolean {
  return value.startsWith(TEXT_PREFIX) && isCurrentBlob(Buffer.from(value.slice(TEXT_PREFIX.length), "base64"), ring);
}
