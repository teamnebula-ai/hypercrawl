import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  encrypt, isCurrentBlob, isCurrentText, loadKeyring, open, openJson, openText, seal, sealJson, sealText,
} from "./crypto.js";

const hex = () => randomBytes(32).toString("hex");
const bind = (tenantId = "A", recordId = "r1", purpose = "sessions.storage_state") => ({ purpose, tenantId, recordId });

describe("crypto keyring and AEAD binding", () => {
  it("seals with the first key id and opens with any key in the ring", () => {
    const k1 = hex(), k2 = hex();
    const old = loadKeyring({ HYPERCRAWL_ENC_KEYS: `k1:${k1}` });
    const blob = seal(Buffer.from("secret"), bind(), old);
    expect(blob.subarray(0, 4).toString("latin1")).toBe("HCE2");
    const rotated = loadKeyring({ HYPERCRAWL_ENC_KEYS: `k2:${k2},k1:${k1}` });
    expect(rotated.current.kid).toBe("k2");
    expect(open(blob, bind(), [], rotated).toString()).toBe("secret");
    expect(isCurrentBlob(blob, rotated)).toBe(false);
    expect(isCurrentBlob(seal(Buffer.from("x"), bind(), rotated), rotated)).toBe(true);
    // Dropping the old key makes its blobs unreadable, with a clear error.
    expect(() => open(blob, bind(), [], loadKeyring({ HYPERCRAWL_ENC_KEYS: `k2:${k2}` }))).toThrow(/key id k1/);
  });

  it("binds a blob to its tenant, record and purpose", () => {
    const ring = loadKeyring({ HYPERCRAWL_ENC_KEYS: `k1:${hex()}` });
    const blob = seal(Buffer.from("cookie"), bind("A", "r1"), ring);
    expect(() => open(blob, bind("B", "r1"), [], ring)).toThrow();
    expect(() => open(blob, bind("A", "r2"), [], ring)).toThrow();
    expect(() => open(blob, bind("A", "r1", "platform_accounts.proxy_url"), [], ring)).toThrow();
    expect(open(blob, bind("A", "r1"), [], ring).toString()).toBe("cookie");
  });

  it("detects tampering with the authenticated key id", () => {
    const k = hex();
    const ring = loadKeyring({ HYPERCRAWL_ENC_KEYS: `aa:${k},bb:${k}` });
    const blob = seal(Buffer.from("x"), bind(), ring);
    const forged = Buffer.from(blob);
    forged.write("bb", 5, "latin1");
    expect(() => open(forged, bind(), [], ring)).toThrow();
  });

  it("reads legacy v1 blobs with their old AAD, under SESSION_ENC_KEY alone or next to a new ring", () => {
    const legacyKey = hex();
    const legacy = encrypt(Buffer.from("old"), Buffer.from(legacyKey, "hex"));
    const legacyBound = encrypt(Buffer.from("old-id"), Buffer.from(legacyKey, "hex"), Buffer.from("r1"));
    const alone = loadKeyring({ SESSION_ENC_KEY: legacyKey });
    expect(alone.current.kid).toBe("k0");
    expect(open(legacy, bind(), [undefined], alone).toString()).toBe("old");
    const mixed = loadKeyring({ HYPERCRAWL_ENC_KEYS: `k9:${hex()}`, SESSION_ENC_KEY: legacyKey });
    expect(mixed.entries.map((e) => e.kid)).toEqual(["k9", "k0"]);
    expect(open(legacyBound, bind(), [undefined, "r1"], mixed).toString()).toBe("old-id");
    expect(() => open(legacy, bind(), [], mixed)).toThrow();
  });

  it("round-trips JSON and text, and passes legacy plaintext text through", () => {
    process.env.HYPERCRAWL_ENC_KEYS = `t1:${hex()}`;
    try {
      expect(openJson(sealJson({ a: 1 }, bind()), bind())).toEqual({ a: 1 });
      const t = sealText("whsec", bind("A", "w1", "webhooks.secret"));
      expect(t.startsWith("hcenc:")).toBe(true);
      expect(t).not.toContain("whsec");
      expect(openText(t, bind("A", "w1", "webhooks.secret"))).toBe("whsec");
      expect(() => openText(t, bind("B", "w1", "webhooks.secret"))).toThrow();
      expect(openText("plain-legacy", bind())).toBe("plain-legacy");
      expect(isCurrentText(t)).toBe(true);
      expect(isCurrentText("plain-legacy")).toBe(false);
    } finally { delete process.env.HYPERCRAWL_ENC_KEYS; }
  });

  it("rejects malformed keyrings and missing keys", () => {
    expect(() => loadKeyring({})).toThrow(/HYPERCRAWL_ENC_KEYS or SESSION_ENC_KEY/);
    expect(() => loadKeyring({ HYPERCRAWL_ENC_KEYS: hex() })).toThrow(/kid/);
    expect(() => loadKeyring({ HYPERCRAWL_ENC_KEYS: `a:${hex()},a:${hex()}` })).toThrow(/repeats/);
    expect(() => loadKeyring({ HYPERCRAWL_ENC_KEYS: "a:short" })).toThrow(/32 bytes/);
    expect(() => loadKeyring({ HYPERCRAWL_ENC_KEYS: `k0:${hex()}`, SESSION_ENC_KEY: hex() })).toThrow(/k0 is reserved/);
  });
});
