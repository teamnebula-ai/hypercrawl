/**
 * Shared at-rest encryption for credential blobs (authed sessions, pooled
 * account states). AES-256-GCM with a key supplied out-of-band via
 * SESSION_ENC_KEY; the key never touches the database.
 *
 * Blob layout:  [ 12-byte IV ][ 16-byte GCM auth tag ][ ciphertext … ]
 *
 * Extracted from sessions.ts so `sessions` and `platform_accounts` share ONE
 * implementation rather than drifting two copies of security-critical code.
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const IV_LEN = 12; // GCM standard nonce length
const TAG_LEN = 16; // GCM auth tag length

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

/**
 * `aad` binds a blob to its owner (for example the account id): the same
 * ciphertext copied onto another row then fails to decrypt instead of logging
 * that row in as someone else.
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

/** Encrypt a JSON-serializable value into a credential blob. */
export function encryptJson(value: unknown, aad?: string): Buffer {
  return encrypt(Buffer.from(JSON.stringify(value), "utf8"), loadKey(), aad ? Buffer.from(aad) : undefined);
}

/** Decrypt a credential blob back into a parsed JSON value. */
export function decryptJson<T>(blob: Buffer, aad?: string): T {
  return JSON.parse(decrypt(blob, loadKey(), aad ? Buffer.from(aad) : undefined).toString("utf8")) as T;
}
