/**
 * Encrypted session store tests — against an EPHEMERAL Postgres (testcontainers).
 *
 * Proves: encrypt→put→get→decrypt round-trips; a wrong SESSION_ENC_KEY fails to
 * decrypt (GCM auth-tag mismatch); tenant A's session is invisible to tenant B.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { sessions } from "@hypercrawl/db";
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

  it("treats a wrong SESSION_ENC_KEY as no usable session (skip undecryptable rows)", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("local", "wrongkey.com", state("wrongkey"));
    // Swap to a different valid 32-byte key — GCM auth tag verification fails.
    // getSessions skips undecryptable rows (same path as corrupt ciphertext) so
    // one bad blob cannot blank sibling accounts; with only that row, lookup is null.
    process.env.SESSION_ENC_KEY = KEY_B;
    expect(await store.getSession("local", "wrongkey.com")).toBeNull();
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

/**
 * The parent-domain walk, against real rows.
 *
 * sessionDomainCandidates is unit-tested on its own, but the ordering it
 * promises only means anything once getSession is issuing one query per
 * candidate and stopping at the first hit. These exercise that loop against
 * Postgres, which is where the original bug lived: a session saved for
 * `linkedin.com` produced a null lookup for `www.linkedin.com`, the context
 * opened unauthenticated, and the crawl came back with an authwall and no
 * error — so it read as an expired login.
 */
describe.skipIf(!RUN)("SessionStore domain fallback", () => {
  it("serves a parent-domain session to a subdomain host", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("local", "linkedin.com", state("li"));
    // www is the reported case; m. is the one no caller's www-stripping rescues.
    for (const host of ["www.linkedin.com", "m.linkedin.com", "careers.eu.linkedin.com"]) {
      const got = await store.getSession("local", host);
      expect(got, host).not.toBeNull();
      expect((got!.cookies[0] as { value: string }).value, host).toBe("tok-li");
    }
  });

  it("prefers the exact host over its parent when both are stored", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("local", "facebook.com", state("apex"));
    await store.putSession("local", "m.facebook.com", state("mobile"));
    const exact = await store.getSession("local", "m.facebook.com");
    expect((exact!.cookies[0] as { value: string }).value).toBe("tok-mobile");
    // A sibling subdomain with no session of its own still falls back to the apex.
    const sibling = await store.getSession("local", "www.facebook.com");
    expect((sibling!.cookies[0] as { value: string }).value).toBe("tok-apex");
  });

  it("stops before a bare TLD: a session stored under `com` never matches", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("local", "com", state("tld"));
    expect(await store.getSession("local", "unclaimed-example.com")).toBeNull();
  });

  it("normalizes the looked-up host (case and port)", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("local", "normalize.com", state("norm"));
    const got = await store.getSession("local", "WWW.Normalize.com:443");
    expect((got!.cookies[0] as { value: string }).value).toBe("tok-norm");
  });

  it("returns null when neither the host nor any parent has a session", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    expect(await store.getSession("local", "a.b.no-session-anywhere.test")).toBeNull();
  });

  it("keeps tenant isolation across the parent walk", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("local", "tenant-walk.com", state("mine"));
    // The parent row exists — but for the other tenant, so the walk must still miss.
    expect(await store.getSession("other", "www.tenant-walk.com")).toBeNull();
  });
});

describe.skipIf(!RUN)("SessionStore.deleteSession", () => {
  it("deletes only the named domain for the named tenant", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("local", "delete-me.com", state("mine"));
    await store.putSession("other", "delete-me.com", state("theirs"));

    // Tenant B cannot remove tenant A's session, even for the same domain.
    expect(await store.deleteSession("other", "delete-me.com")).toBe(1);
    expect(await store.getSession("local", "delete-me.com")).not.toBeNull();

    // The domain is normalized the same way putSession normalizes it.
    expect(await store.deleteSession("local", "DELETE-ME.com:443")).toBe(1);
    expect(await store.getSession("local", "delete-me.com")).toBeNull();
    expect(await store.deleteSession("local", "delete-me.com")).toBe(0);
  });
});

function xLogin(id: string, token: string): StorageState {
  return {
    cookies: [
      { name: "auth_token", value: token, domain: ".x.com", path: "/" },
      { name: "twid", value: `u%3D${id}`, domain: ".x.com", path: "/" },
    ],
    origins: [],
  };
}
const tokenOf = (s: StorageState | null) => (s?.cookies[0] as { value?: string } | undefined)?.value;

describe.skipIf(!RUN)("SessionStore: several accounts per domain", () => {
  it("keeps each account's login side by side; a resave only replaces that account", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("local", "acct.x.com", xLogin("1", "alice-1"), undefined, "1");
    await store.putSession("local", "acct.x.com", xLogin("2", "yuni-1"), undefined, "2");
    await store.putSession("local", "acct.x.com", xLogin("1", "alice-2"), undefined, "1");
    const all = await store.getSessions("local", "acct.x.com");
    expect(all.map((s) => [s.account, tokenOf(s.state)])).toEqual([["1", "alice-2"], ["2", "yuni-1"]]);
  });

  it("orders resaves by the database clock, so saves in the same millisecond keep their order", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    // Freeze JavaScript's clock: every save below happens "in the same millisecond".
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-14T12:00:00.000Z") });
    try {
      await store.putSession("local", "tie.x.com", xLogin("1", "a1"), undefined, "1");
      await store.putSession("local", "tie.x.com", xLogin("2", "b1"), undefined, "2");
      await store.putSession("local", "tie.x.com", xLogin("1", "a2"), undefined, "1");
      expect((await store.getSessions("local", "tie.x.com")).map((s) => s.account)).toEqual(["1", "2"]);
      await store.putSession("local", "tie.x.com", xLogin("2", "b2"), undefined, "2");
      expect((await store.getSessions("local", "tie.x.com")).map((s) => s.account)).toEqual(["2", "1"]);
    } finally { vi.useRealTimers(); }
  });

  it("tries a login that hit the login wall last, keeps it, and a fresh save clears the mark", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("local", "wall.x.com", xLogin("1", "a"), undefined, "1");
    await store.putSession("local", "wall.x.com", xLogin("2", "b"), undefined, "2");
    expect(await store.markSessionFailed("local", "wall.x.com", "2")).toBe(1);
    expect(tokenOf(await store.getSession("local", "wall.x.com"))).toBe("a");
    expect(await store.markSessionFailed("local", "wall.x.com", "1")).toBe(1);
    const failed = await store.getSessions("local", "wall.x.com");
    expect(failed).toHaveLength(2);
    expect(failed.every((s) => s.failedAt instanceof Date)).toBe(true);
    await store.putSession("local", "wall.x.com", xLogin("2", "b2"), undefined, "2");
    const after = await store.getSessions("local", "wall.x.com");
    expect(after[0]).toMatchObject({ account: "2", failedAt: null });
    expect(tokenOf(after[0]!.state)).toBe("b2");
  });

  it("drops the pre-account copy of the same login once it is saved under its id, never another account's", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("local", "legacy.x.com", xLogin("1", "old"));
    await store.putSession("local", "legacy.x.com", xLogin("2", "yuni"), undefined, "2");
    expect((await store.getSessions("local", "legacy.x.com")).map((s) => s.account).sort()).toEqual(["", "2"]);
    await store.putSession("local", "legacy.x.com", xLogin("1", "new"), undefined, "1");
    expect((await store.getSessions("local", "legacy.x.com")).map((s) => s.account).sort()).toEqual(["1", "2"]);
  });

  it("deletes one account's login, or every account's for the domain", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("local", "del.x.com", xLogin("1", "a"), undefined, "1");
    await store.putSession("local", "del.x.com", xLogin("2", "b"), undefined, "2");
    expect(await store.deleteSession("local", "del.x.com", "1")).toBe(1);
    expect((await store.getSessions("local", "del.x.com")).map((s) => s.account)).toEqual(["2"]);
    await store.putSession("local", "del.x.com", xLogin("1", "a"), undefined, "1");
    expect(await store.deleteSession("local", "del.x.com")).toBe(2);
  });

  it("keeps another tenant's accounts out of the list", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("other", "iso.x.com", xLogin("9", "theirs"), undefined, "9");
    expect(await store.getSessions("local", "iso.x.com")).toEqual([]);
    expect(await store.markSessionFailed("local", "iso.x.com", "9")).toBe(0);
  });

  it("skips a corrupt ciphertext row instead of failing the whole domain list", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("local", "mix.example.com", state("good"), undefined, "ok");
    await env.db.insert(sessions).values({
      tenantId: "local",
      domain: "mix.example.com",
      account: "bad",
      storageStateEncrypted: Buffer.from("not-valid-gcm-ciphertext"),
    });
    const rows = await store.getSessions("local", "mix.example.com");
    expect(rows.map((r) => r.account)).toEqual(["ok"]);
    expect(tokenOf(rows[0]!.state)).toBe("tok-good");
  });
});

describe.skipIf(!RUN)("SessionStore: logins that also live in a server browser profile", () => {
  it("marks exactly one account's row as profile-seeded, and a resave keeps the mark", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("local", "prof.x.com", xLogin("1", "a"), undefined, "1");
    await store.putSession("local", "prof.x.com", xLogin("2", "b"), undefined, "2");
    expect(await store.markProfileSeeded("local", "prof.x.com", "1")).toBe(1);
    const rows = await store.getSessions("local", "prof.x.com");
    expect(rows.find((s) => s.account === "1")!.profileSeededAt).toBeInstanceOf(Date);
    expect(rows.find((s) => s.account === "2")!.profileSeededAt).toBeNull();
    await store.putSession("local", "prof.x.com", xLogin("1", "a2"), undefined, "1");
    const listed = await store.listSessions("local");
    expect(listed.find((s) => s.domain === "prof.x.com" && s.account === "1")!.profileSeededAt).toBeInstanceOf(Date);
  });

  it("never marks another tenant's row", async () => {
    process.env.SESSION_ENC_KEY = KEY_A;
    await store.putSession("other", "prof-iso.x.com", xLogin("9", "theirs"), undefined, "9");
    expect(await store.markProfileSeeded("local", "prof-iso.x.com", "9")).toBe(0);
    expect((await store.listSessions("other")).find((s) => s.domain === "prof-iso.x.com")!.profileSeededAt).toBeNull();
  });
});
