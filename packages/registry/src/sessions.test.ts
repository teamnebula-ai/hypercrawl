/**
 * Encrypted session store tests — against an EPHEMERAL Postgres (testcontainers).
 *
 * Proves: encrypt→put→get→decrypt round-trips; a wrong SESSION_ENC_KEY fails to
 * decrypt (GCM auth-tag mismatch); tenant A's session is invisible to tenant B.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes } from "node:crypto";
import { SessionStore, type StorageState } from "./sessions.js";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "./test-helpers.js";

const KEY_A = randomBytes(32).toString("hex");
const KEY_B = randomBytes(32).toString("hex");

// The Postgres-backed suite needs testcontainers (Docker). Skip cleanly where
// no container runtime is reachable; it runs fully on CI/dev. See hasContainerRuntime.
const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let store: SessionStore;

function state(tag: string): StorageState {
  return {
    cookies: [{ name: "sid", value: `tok-${tag}`, domain: `${tag}.com`, path: "/" }],
    origins: [],
  };
}

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["local", "other"]);
    store = new SessionStore(env.db);
  }, 180_000);

  afterAll(async () => {
    await stopRegistryTestDb(env);
    delete process.env.SESSION_ENC_KEY;
  });
}

describe.skipIf(!RUN)("SessionStore (encrypted, per-tenant)", () => {
  it("round-trips: encrypt → put → get → decrypt", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("local", "example.com", state("example"));
    const got = await store.getSession("local", "example.com");
    expect(got).not.toBeNull();
    expect(got!.cookies).toHaveLength(1);
    expect((got!.cookies[0] as { value: string }).value).toBe("tok-example");
    expect(got!.origins).toEqual([]);
  });

  it("stores ciphertext at rest, not plaintext", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("local", "secret.com", state("secret"));
    // Read the raw bytea straight from the DB; it must NOT contain the plaintext token.
    const res = await env.admin.query<{ storage_state_encrypted: Buffer }>(
      "SELECT storage_state_encrypted FROM sessions WHERE tenant_id = $1 AND domain = $2",
      ["local", "secret.com"],
    );
    const blob = res.rows[0]!.storage_state_encrypted;
    expect(blob.includes(Buffer.from("tok-secret"))).toBe(false);
  });

  it("upsert replaces an existing session for the same (tenant, domain)", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("local", "dupe.com", state("first"));
    await store.putSession("local", "dupe.com", {
      cookies: [{ name: "sid", value: "tok-second", domain: "dupe.com", path: "/" }],
      origins: [],
    });
    const got = await store.getSession("local", "dupe.com");
    expect((got!.cookies[0] as { value: string }).value).toBe("tok-second");
  });

  it("fails to decrypt with the wrong SESSION_ENC_KEY", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("local", "wrongkey.com", state("wrongkey"));
    // Swap to a different valid 32-byte key — GCM auth tag verification must fail.
    process.env.SESSION_ENC_KEY = KEY_B;
    await expect(store.getSession("local", "wrongkey.com")).rejects.toThrow();
    process.env.SESSION_ENC_KEY = KEY_A;
  });

  it("throws a clear error when SESSION_ENC_KEY is missing", async () => {
    delete process.env.SESSION_ENC_KEY;
    await expect(store.putSession("local", "nokey.com", state("nokey"))).rejects.toThrow(
      /SESSION_ENC_KEY/,
    );
    process.env.SESSION_ENC_KEY = KEY_A;
  });

  it("throws when SESSION_ENC_KEY is the wrong length", async () => {
    process.env.SESSION_ENC_KEY = "deadbeef"; // 4 bytes, not 32
    await expect(store.putSession("local", "shortkey.com", state("short"))).rejects.toThrow(
      /32 bytes/,
    );
    process.env.SESSION_ENC_KEY = KEY_A;
  });

  it("tenant isolation: tenant A's session is invisible to tenant B", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("local", "shared-domain.com", state("a"));
    const fromOther = await store.getSession("other", "shared-domain.com");
    expect(fromOther).toBeNull();
  });

  it("a session saved under a www/mixed-case host is found by its own crawl", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    // Saved the way a user types it; looked up the way the crawl sees it.
    await store.putSession("local", "WWW.Portal-Login.com", state("portal"));
    const viaWww = await store.getSession("local", "www.portal-login.com");
    expect(viaWww).not.toBeNull();
    expect((viaWww!.cookies[0] as { value: string }).value).toBe("tok-portal");
  });

  it("listSessions returns metadata for the tenant only", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("other", "other-only.com", state("o"));
    const localList = await store.listSessions("local");
    expect(localList.find((s) => s.domain === "other-only.com")).toBeUndefined();
    const otherList = await store.listSessions("other");
    expect(otherList.find((s) => s.domain === "other-only.com")).toBeDefined();
  });
});
