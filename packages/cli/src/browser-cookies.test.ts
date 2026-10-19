import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createCipheriv, pbkdf2Sync } from "node:crypto";
import {
  BROWSERS,
  chromeTimeToUnix,
  decryptValue,
  domainMatches,
  encryptionKey,
  linuxKeyringPresent,
  findBrowser,
  rowToCookie,
  stripDomainHash,
  type RawCookieRow,
} from "./browser-cookies.js";

const CHROME = findBrowser("chrome");
const KEY = pbkdf2Sync("test-password", "saltysalt", 1003, 16, "sha1");

/** Encrypt exactly the way Chromium does, so the decrypt path is tested end to end. */
function seal(value: string, opts: { domainHash?: boolean } = {}): Buffer {
  const body = opts.domainHash ? Buffer.concat([Buffer.alloc(32, 0xab), Buffer.from(value, "utf8")]) : Buffer.from(value, "utf8");
  const pad = 16 - (body.length % 16);
  const padded = Buffer.concat([body, Buffer.alloc(pad, pad)]);
  const cipher = createCipheriv("aes-128-cbc", KEY, Buffer.alloc(16, " "));
  cipher.setAutoPadding(false);
  return Buffer.concat([Buffer.from("v10", "latin1"), cipher.update(padded), cipher.final()]);
}

describe("domainMatches", () => {
  // The bug that makes an import return zero cookies for a domain the browser
  // is plainly signed into: Chromium spreads one session across three spellings
  // of the host and an exact-string match catches only one of them.
  it("accepts every spelling Chromium writes for one site", () => {
    for (const host of ["linkedin.com", ".linkedin.com", "www.linkedin.com", ".www.linkedin.com"]) {
      expect(domainMatches(host, "linkedin.com"), host).toBe(true);
    }
  });

  it("does not match a different registrable domain", () => {
    expect(domainMatches(".linkedin-ei.com", "linkedin.com")).toBe(false);
    expect(domainMatches(".notlinkedin.com", "linkedin.com")).toBe(false);
    expect(domainMatches(".evil-linkedin.com.attacker.net", "linkedin.com")).toBe(false);
  });

  it("ignores a leading dot on the requested domain too", () => {
    expect(domainMatches("www.linkedin.com", ".linkedin.com")).toBe(true);
  });
});

describe("decryptValue", () => {
  it("round-trips a v10 value", () => {
    expect(decryptValue(seal("AQEDATxx-session-token"), KEY)).toBe("AQEDATxx-session-token");
  });

  it("strips the 32-byte domain hash Chromium >=130 prepends", () => {
    expect(decryptValue(seal("AQEDATxx-session-token", { domainHash: true }), KEY)).toBe("AQEDATxx-session-token");
  });

  it("keeps a short printable value that could be mistaken for a hash", () => {
    expect(decryptValue(seal("true"), KEY)).toBe("true");
  });

  it("passes through an unencrypted legacy value", () => {
    expect(decryptValue(Buffer.from("plain", "utf8"), KEY)).toBe("plain");
  });

  it("returns empty for an empty blob rather than throwing", () => {
    expect(decryptValue(Buffer.alloc(0), KEY)).toBe("");
  });

  it.each([
    ["encrypted", seal("synthetic-session"), "synthetic-session"],
    ["domain-hash", seal("synthetic-session", { domainHash: true }), "synthetic-session"],
    ["plaintext", Buffer.from("plain-☃", "utf8"), "plain-☃"],
    ["empty", Buffer.alloc(0), ""],
  ] as const)("decodes a SQLite-style Uint8Array %s blob", (_label, bytes, expected) => {
    expect(decryptValue(new Uint8Array(bytes), KEY)).toBe(expected);
  });

  it("uses only the selected Uint8Array byte range", () => {
    const bytes = seal("synthetic-subview");
    const backing = new Uint8Array(bytes.length + 8).fill(0xab);
    backing.set(bytes, 4);
    expect(decryptValue(backing.subarray(4, -4), KEY)).toBe("synthetic-subview");
  });

  it("decodes a BLOB returned by an in-memory SQLite query", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE cookies (encrypted_value BLOB)");
      db.prepare("INSERT INTO cookies VALUES (?)").run(seal("synthetic-sqlite"));
      const row = db.prepare("SELECT encrypted_value FROM cookies").get()!;
      expect(row.encrypted_value).toBeInstanceOf(Uint8Array);
      expect(Buffer.isBuffer(row.encrypted_value)).toBe(false);
      expect(decryptValue(row.encrypted_value as Uint8Array, KEY)).toBe("synthetic-sqlite");
    } finally { db.close(); }
  });

  it("refuses unreadable output from the wrong encryption key", () => {
    const wrongKey = pbkdf2Sync("wrong-password", "saltysalt", 1003, 16, "sha1");
    expect(() => decryptValue(seal("AQEDATxx-session-token"), wrongKey)).toThrow(/unreadable|encryption key/i);
  });
});

describe("Node 20 compatibility", () => {
  it("loads node:sqlite only when a browser profile is read", () => {
    const source = readFileSync(new URL("./browser-cookies.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/^import\s+\{[^}]*DatabaseSync[^}]*\}\s+from\s+["']node:sqlite["'];?$/m);
    expect(source).toContain('await import("node:sqlite")');
  });
});

describe("stripDomainHash", () => {
  it("leaves a fully printable payload alone", () => {
    const v = Buffer.from("a".repeat(40), "utf8");
    expect(stripDomainHash(v).toString()).toBe("a".repeat(40));
  });

  it("drops a binary 32-byte prefix", () => {
    const v = Buffer.concat([Buffer.alloc(32, 0x00), Buffer.from("value", "utf8")]);
    expect(stripDomainHash(v).toString()).toBe("value");
  });
});

describe("rowToCookie", () => {
  const base: RawCookieRow = {
    host_key: ".www.linkedin.com",
    name: "li_at",
    path: "/",
    expires_utc: 13_400_000_000_000_000,
    is_secure: 1,
    is_httponly: 1,
    samesite: -1,
    encrypted_value: seal("session-value"),
  };

  // li_at is httpOnly and is the only cookie that logs LinkedIn in. Losing the
  // flag here would produce a session that looks complete and is signed out.
  it("preserves httpOnly, which carries the login", () => {
    expect(rowToCookie(base, KEY).httpOnly).toBe(true);
  });

  it("preserves secure and the host as stored", () => {
    const c = rowToCookie(base, KEY);
    expect(c.secure).toBe(true);
    expect(c.domain).toBe(".www.linkedin.com");
    expect(c.value).toBe("session-value");
  });

  it("maps every sameSite encoding", () => {
    expect(rowToCookie({ ...base, samesite: 0 }, KEY).sameSite).toBe("None");
    expect(rowToCookie({ ...base, samesite: 1 }, KEY).sameSite).toBe("Lax");
    expect(rowToCookie({ ...base, samesite: 2 }, KEY).sameSite).toBe("Strict");
    expect(rowToCookie({ ...base, samesite: -1 }, KEY).sameSite).toBe("unspecified");
  });

  it("defaults a blank path to /", () => {
    expect(rowToCookie({ ...base, path: "" }, KEY).path).toBe("/");
  });
});

describe("chromeTimeToUnix", () => {
  it("converts microseconds since 1601 to unix seconds", () => {
    // 13400000000000000us -> 2025-05-13T16:53:20Z
    expect(chromeTimeToUnix(13_400_000_000_000_000)).toBe(1_755_526_400);
  });

  it("maps a session cookie's zero expiry to -1", () => {
    expect(chromeTimeToUnix(0)).toBe(-1);
  });
});

describe("encryptionKey", () => {
  it("derives the macOS key from the keychain password", () => {
    const key = encryptionKey(CHROME, "darwin", () => "test-password");
    expect(key.equals(KEY)).toBe(true);
  });

  it("explains the keychain prompt when the lookup is refused", () => {
    expect(() =>
      encryptionKey(CHROME, "darwin", () => {
        throw new Error("exit 44");
      }),
    ).toThrow(/keychain.*Allow/s);
  });
});

describe("findBrowser", () => {
  it("is case insensitive", () => {
    expect(findBrowser("Comet").id).toBe("comet");
  });

  it("names the known browsers when given an unknown one", () => {
    expect(() => findBrowser("netscape")).toThrow(/Known: .*comet/);
  });

  it("covers the Chromium forks in common use", () => {
    const ids = BROWSERS.map((b) => b.id);
    for (const id of ["chrome", "comet", "brave", "edge", "arc", "vivaldi"]) expect(ids).toContain(id);
  });
});
/**
 * The failure this guards against is the quiet one: a key derived with the
 * wrong scheme still decrypts to *bytes*, and `httpOnly` is read from the
 * database rather than from the plaintext, so the existing guard still passes.
 * The captured session then looks valid and is logged out.
 */
describe("unsupported platforms are refused, not guessed at", () => {
  const spec = findBrowser("chrome");

  it("refuses Windows instead of deriving a Linux key", () => {
    expect(() => encryptionKey(spec, "win32")).toThrow(/not supported on win32/);
    expect(() => encryptionKey(spec, "win32")).toThrow(/DPAPI/);
  });

  it("refuses other platforms too", () => {
    for (const plat of ["freebsd", "aix", "sunos"] as const) {
      expect(() => encryptionKey(spec, plat)).toThrow(/not supported on/);
    }
  });

  it("still derives the no-keyring Linux key, which is the headless case", () => {
    const prev = process.env.DBUS_SESSION_BUS_ADDRESS;
    delete process.env.DBUS_SESSION_BUS_ADDRESS;
    try {
      const key = encryptionKey(spec, "linux");
      expect(key).toEqual(pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1"));
    } finally {
      if (prev === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS;
      else process.env.DBUS_SESSION_BUS_ADDRESS = prev;
    }
  });
});

describe("linuxKeyringPresent errs toward refusing", () => {
  it("is false with no session bus — the headless server case", () => {
    expect(linuxKeyringPresent({})).toBe(false);
  });

  it("is true for a desktop session, where the key lives in the keyring", () => {
    expect(
      linuxKeyringPresent({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/bus", XDG_CURRENT_DESKTOP: "GNOME" }),
    ).toBe(true);
    expect(
      linuxKeyringPresent({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/bus", KDE_FULL_SESSION: "true" }),
    ).toBe(true);
  });

  it("can be overridden explicitly, because a false positive should cost only a flag", () => {
    expect(
      linuxKeyringPresent({
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/bus",
        XDG_CURRENT_DESKTOP: "GNOME",
        HYPERCRAWL_ASSUME_NO_KEYRING: "1",
      }),
    ).toBe(false);
  });
});
