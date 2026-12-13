import { isLinkedInDomain, LINKEDIN_PROFILE_REQUIRED } from "@hypercrawl/core";
/**
 * Read a logged-in session straight out of a local Chromium profile.
 *
 * `auth save` normally pulls cookies from the Collector extension over the WS
 * bridge. That needs the extension installed, loaded, and a browser it supports
 * — and when any of that is missing the command just waits 30 seconds and dies.
 * This is the other way in: open the profile's own cookie database, decrypt it
 * with the key the browser keeps in the OS keychain, and hand back the same
 * `Cookie[]` the bridge would have produced.
 *
 * ## httpOnly is the whole point
 *
 * Session cookies are httpOnly. `li_at`, the only cookie that actually logs you
 * into LinkedIn, is httpOnly; `JSESSIONID`, `liap` and `bcookie` beside it are
 * not. An importer that skips httpOnly cookies therefore appears to work —
 * it copies 30 cookies, reports success, and produces a browser that is quietly
 * logged out. That is a genuinely expensive failure to debug, because every
 * visible signal says the import succeeded.
 *
 * So: this reads httpOnly cookies, and `readBrowserCookies` refuses to return a
 * session that has none of the domain's httpOnly cookies when the profile
 * plainly has some.
 */

import { execFileSync } from "node:child_process";
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir, platform } from "node:os";
import { join } from "node:path";
import type { Cookie } from "@hypercrawl/bridge";

/** A Chromium-family browser we know how to read. */
export interface BrowserSpec {
  /** Lowercase id used on the command line. */
  id: string;
  /** Human name, for messages. */
  label: string;
  /** Profile directory relative to the platform's app-data root. */
  macDir: string;
  linuxDir: string;
  /** macOS keychain generic-password service and account. */
  keychainService: string;
  keychainAccount: string;
}

export const BROWSERS: BrowserSpec[] = [
  { id: "chrome", label: "Google Chrome", macDir: "Google/Chrome", linuxDir: "google-chrome", keychainService: "Chrome Safe Storage", keychainAccount: "Chrome" },
  { id: "chromium", label: "Chromium", macDir: "Chromium", linuxDir: "chromium", keychainService: "Chromium Safe Storage", keychainAccount: "Chromium" },
  { id: "comet", label: "Comet", macDir: "Comet", linuxDir: "comet", keychainService: "Comet Safe Storage", keychainAccount: "Comet" },
  { id: "brave", label: "Brave", macDir: "BraveSoftware/Brave-Browser", linuxDir: "BraveSoftware/Brave-Browser", keychainService: "Brave Safe Storage", keychainAccount: "Brave" },
  { id: "edge", label: "Microsoft Edge", macDir: "Microsoft Edge", linuxDir: "microsoft-edge", keychainService: "Microsoft Edge Safe Storage", keychainAccount: "Microsoft Edge" },
  { id: "arc", label: "Arc", macDir: "Arc/User Data", linuxDir: "arc", keychainService: "Arc Safe Storage", keychainAccount: "Arc" },
  { id: "vivaldi", label: "Vivaldi", macDir: "Vivaldi", linuxDir: "vivaldi", keychainService: "Vivaldi Safe Storage", keychainAccount: "Vivaldi" },
];

export function findBrowser(id: string): BrowserSpec {
  const spec = BROWSERS.find((b) => b.id === id.toLowerCase());
  if (!spec) {
    throw new Error(`unknown browser ${JSON.stringify(id)}. Known: ${BROWSERS.map((b) => b.id).join(", ")}`);
  }
  return spec;
}

/**
 * Where the cookie database lives for a browser + profile.
 *
 * Chromium keeps cookies under the profile directory ("Default", "Profile 1",
 * ...), and newer builds moved the file down into a `Network/` subdirectory. We
 * check the new location first and fall back, because both are still in the
 * wild depending on when the profile was created.
 */
export function cookieDbPath(spec: BrowserSpec, profile = "Default", home = homedir(), plat = platform()): string {
  const root =
    plat === "darwin"
      ? join(home, "Library", "Application Support", spec.macDir)
      : plat === "win32"
        ? join(home, "AppData", "Local", spec.macDir, "User Data")
        : join(home, ".config", spec.linuxDir);
  const candidates = [join(root, profile, "Network", "Cookies"), join(root, profile, "Cookies")];
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new Error(
      `no cookie database for ${spec.label} profile ${JSON.stringify(profile)}. Looked in:\n  ${candidates.join("\n  ")}`,
    );
  }
  return found;
}

/**
 * The AES key the browser encrypts cookie values with.
 *
 * macOS keeps a random password in the login keychain and derives the key from
 * it; Linux either uses the desktop keyring or, with no keyring, the literal
 * string "peanuts". The iteration counts differ by platform and are not
 * negotiable — they are baked into Chromium.
 */
export function encryptionKey(spec: BrowserSpec, plat = platform(), readPassword?: (s: BrowserSpec) => string): Buffer {
  const read =
    readPassword ??
    ((s: BrowserSpec) =>
      execFileSync("security", ["find-generic-password", "-w", "-s", s.keychainService, "-a", s.keychainAccount], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim());

  if (plat === "darwin") {
    let password: string;
    try {
      password = read(spec);
    } catch {
      throw new Error(
        `could not read the ${spec.label} encryption key from the keychain. macOS shows a prompt the ` +
          `first time — click Allow (or Always Allow) and run this again.`,
      );
    }
    return pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
  }
  // Anything that is not darwin or Linux is refused outright rather than
  // guessed at. Windows is the one that matters: Chromium there wraps the key
  // with DPAPI and encrypts values as AES-256-GCM under a key stored in Local
  // State, which has nothing to do with the PBKDF2 path below. Falling through
  // would derive a key that decrypts to bytes, pass the httpOnly guard (that
  // flag is read from the DB, not from the plaintext), and produce a session
  // that looks captured and is logged out — the exact failure this command
  // exists to prevent.
  if (plat !== "linux") {
    throw new Error(
      `capturing cookies from a local browser profile is not supported on ${plat}. ` +
        `Only macOS and Linux are implemented. On Windows, Chromium encrypts cookie values with ` +
        `DPAPI + AES-256-GCM, which needs a different implementation — decrypting with the Linux ` +
        `scheme would silently produce a logged-out session that still looks valid. ` +
        `Use \`hypercrawl auth save\` from a live browser session instead.`,
    );
  }

  // Linux, and only the no-keyring case. With a desktop keyring (GNOME Keyring,
  // KWallet) Chromium stores a random per-install password there and the
  // constant below is wrong, so refuse rather than derive a key that decrypts
  // to garbage. Headless servers — the case this command is actually for — have
  // no keyring and do use the constant.
  if (linuxKeyringPresent()) {
    throw new Error(
      `${spec.label} on this machine stores its cookie encryption key in the desktop keyring, ` +
        `which this command cannot read. Decrypting with the no-keyring constant would produce a ` +
        `session that looks valid and is logged out. Run this on a headless profile (no keyring), ` +
        `or use \`hypercrawl auth save\` from a live browser session. ` +
        `Set HYPERCRAWL_ASSUME_NO_KEYRING=1 to override if you know this profile was written ` +
        `without a keyring.`,
    );
  }
  return pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
}

/**
 * Is a desktop secret service likely holding this profile's key?
 *
 * Deliberately conservative: a false positive costs a clear error and an
 * override flag, a false negative costs a silently logged-out session. So any
 * sign of a session bus with a secret service counts, and the caller has to opt
 * out explicitly.
 */
export function linuxKeyringPresent(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.HYPERCRAWL_ASSUME_NO_KEYRING === "1") return false;
  // No session bus at all is the headless server case this command targets.
  if (!env.DBUS_SESSION_BUS_ADDRESS) return false;
  // A session bus plus a desktop session is the desktop case.
  return Boolean(env.XDG_CURRENT_DESKTOP || env.GNOME_KEYRING_CONTROL || env.KDE_FULL_SESSION);
}

/**
 * Decrypt one `encrypted_value` blob.
 *
 * Chromium ≥130 prefixes the *plaintext* with a 32-byte SHA-256 of the eTLD+1,
 * so a decrypt that "works" can still hand back 32 bytes of binary followed by
 * the real value. We detect that rather than guessing from a version number,
 * because the version that changed differs across the forks in BROWSERS.
 */
export function decryptValue(encrypted: Buffer | Uint8Array, key: Buffer): string {
  const bytes = Buffer.isBuffer(encrypted) ? encrypted : Buffer.from(encrypted);
  if (bytes.length === 0) return "";
  const prefix = bytes.subarray(0, 3).toString("latin1");
  if (prefix !== "v10" && prefix !== "v11") {
    // Not encrypted at all: very old profiles stored the value in the clear.
    return bytes.toString("utf8");
  }
  const iv = Buffer.alloc(16, " ");
  const decipher = createDecipheriv("aes-128-cbc", key, iv);
  decipher.setAutoPadding(false);
  let out = Buffer.concat([decipher.update(bytes.subarray(3)), decipher.final()]);

  // Strip PKCS#7 padding by hand, since autoPadding is off: a wrong key
  // otherwise throws deep inside OpenSSL instead of here where we can explain.
  const pad = out[out.length - 1] ?? 0;
  if (pad > 0 && pad <= 16 && pad <= out.length) out = out.subarray(0, out.length - pad);

  const value = stripDomainHash(out).toString("utf8");
  if (!looksLikeRealCookieValue(value)) {
    throw new Error(
      "decrypted an unreadable cookie value; the browser encryption key is wrong for this profile",
    );
  }
  return value;
}

/**
 * Drop the 32-byte domain hash Chromium ≥130 puts in front of the value.
 *
 * A cookie value is printable ASCII. If the first 32 bytes are not, they are
 * the hash rather than the value, and the real value starts after them.
 */
export function stripDomainHash(plain: Buffer): Buffer {
  if (plain.length <= 32) return plain;
  const head = plain.subarray(0, 32);
  const printable = head.every((b) => b >= 0x20 && b < 0x7f);
  return printable ? plain : plain.subarray(32);
}

/** Cookie values must stay inside Chromium's printable ASCII storage form. */
export function looksLikeRealCookieValue(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

/**
 * Does a stored `host_key` serve `domain`?
 *
 * Chromium writes the host three different ways — `linkedin.com`,
 * `.linkedin.com`, and `.www.linkedin.com` — and a session is usually spread
 * across all of them. Matching the string exactly is why an import can return
 * zero cookies for a domain the browser is plainly logged into, so this treats
 * the leading dot as insignificant and accepts subdomains.
 */
export function domainMatches(hostKey: string, domain: string): boolean {
  const host = hostKey.replace(/^\./, "").toLowerCase();
  const want = domain.replace(/^\./, "").toLowerCase();
  return host === want || host.endsWith(`.${want}`);
}

/**
 * Chromium stores time as microseconds since 1601-01-01.
 *
 * Accepts a bigint because those microseconds overflow Number.MAX_SAFE_INTEGER:
 * a cookie expiring in 2027 is ~1.34e16 against a safe ceiling of ~9.0e15, so
 * node:sqlite refuses to hand it back as a number at all. Dividing to seconds
 * first brings it back into range.
 */
export function chromeTimeToUnix(microseconds: number | bigint): number {
  if (!microseconds) return -1;
  const seconds = typeof microseconds === "bigint" ? Number(microseconds / 1_000_000n) : Math.floor(microseconds / 1_000_000);
  return seconds - 11_644_473_600;
}

export interface RawCookieRow {
  host_key: string;
  name: string;
  path: string;
  expires_utc: number | bigint;
  is_secure: number | bigint;
  is_httponly: number | bigint;
  samesite: number | bigint;
  encrypted_value: Buffer | Uint8Array;
}

export function rowToCookie(row: RawCookieRow, key: Buffer): Cookie {
  const ss = Number(row.samesite);
  const sameSite = ss === 0 ? "None" : ss === 1 ? "Lax" : ss === 2 ? "Strict" : "unspecified";
  return {
    name: row.name,
    value: decryptValue(row.encrypted_value, key),
    domain: row.host_key,
    path: row.path || "/",
    expires: chromeTimeToUnix(row.expires_utc),
    httpOnly: Number(row.is_httponly) === 1,
    secure: Number(row.is_secure) === 1,
    sameSite,
  };
}

/**
 * Read the profile's cookie rows for a domain.
 *
 * The database is copied first: Chromium holds a lock on the live file, and
 * reading it while the browser is open either fails or returns a torn page.
 */
export async function readRows(dbPath: string, domain: string): Promise<RawCookieRow[]> {
  // 0700 directory, random name. The previous path was predictable and carried
  // default perms, so on a shared Linux box another local user could read a
  // decryptable copy of the cookie database for as long as this call ran.
  // mkdtemp creates 0700 per POSIX and takes no mode option, so the chmod is
  // belt-and-braces against a permissive umask rather than the mechanism.
  const dir = mkdtempSync(join(tmpdir(), "hypercrawl-cookies-"));
  chmodSync(dir, 0o700);
  const copy = join(dir, "cookies.db");
  copyFileSync(dbPath, copy);
  chmodSync(copy, 0o600);
  try {
    // Node 20 does not expose node:sqlite. Keep the optional builtin out of
    // every other CLI command and load it only for --from-browser capture.
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(copy, { readOnly: true });
    try {
      const cols = db.prepare("PRAGMA table_info(cookies)").all() as Array<{ name: string }>;
      // The column was renamed across Chromium versions.
      const httpOnlyCol = cols.some((c) => c.name === "is_httponly") ? "is_httponly" : "httponly";
      const stmt = db.prepare(
        `SELECT host_key, name, path, expires_utc, is_secure, ${httpOnlyCol} AS is_httponly, samesite, encrypted_value FROM cookies`,
      );
      // expires_utc is microseconds since 1601 and routinely exceeds
      // Number.MAX_SAFE_INTEGER, which makes node:sqlite throw rather than
      // round. Read every integer as a bigint and narrow at the edges.
      stmt.setReadBigInts(true);
      const rows = stmt.all() as unknown as RawCookieRow[];
      return rows.filter((r) => domainMatches(r.host_key, domain));
    } finally {
      db.close();
    }
  } finally {
    // Remove the directory, not just the file: the temp dir is ours and would
    // otherwise accumulate one empty 0700 dir per invocation.
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface ReadOpts {
  profile?: string;
  home?: string;
  plat?: NodeJS.Platform;
}

/**
 * Pull a domain's cookies out of a local browser profile.
 *
 * Shaped to drop straight into `authSave`'s `pullCookies` hook, so the save,
 * encryption and per-tenant storage path is exactly the one the bridge uses.
 */
export async function readBrowserCookies(browserId: string, domain: string, opts: ReadOpts = {}): Promise<Cookie[]> {
  if (isLinkedInDomain(domain)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  const spec = findBrowser(browserId);
  const dbPath = cookieDbPath(spec, opts.profile ?? "Default", opts.home, opts.plat);
  const rows = await readRows(dbPath, domain);
  if (rows.length === 0) {
    throw new Error(
      `${spec.label} has no cookies for ${domain}. Sign in to ${domain} in ${spec.label} first, then run this again.`,
    );
  }
  const key = encryptionKey(spec, opts.plat);
  const cookies = rows.map((r) => rowToCookie(r, key));

  // The check that would have caught the bug this feature exists to avoid: a
  // profile holding httpOnly cookies for the domain, and an import producing
  // none of them, is a silently logged-out session rather than a session.
  if (rows.some((r) => Number(r.is_httponly) === 1) && !cookies.some((c) => c.httpOnly)) {
    throw new Error(
      `dropped every httpOnly cookie for ${domain}. Those carry the login, so the saved session would be ` +
        `logged out. This is a bug in the importer, not in your profile.`,
    );
  }
  return cookies;
}
