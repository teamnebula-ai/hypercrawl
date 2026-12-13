/**
 * Org-dedicated accounts: tenant B never sees tenant A's row, the shared pool
 * never selects one, and the session blob only decrypts on its own row.
 * Postgres-backed, so it runs only where a container runtime exists.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import { platformAccounts } from "@hypercrawl/db";
import { AccountStore } from "./accounts.js";
import { OrgAccountStore } from "./org-accounts.js";
import { openJson } from "./crypto.js";
import { accountStateBinding } from "./account-proxy-secret.js";
import { startRegistryTestDb, stopRegistryTestDb, hasContainerRuntime, type RegistryTestEnv } from "./test-helpers.js";

const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let store: OrgAccountStore;
const enrollA = { tenantId: "A", platform: "instagram", label: "hs:org-a:dm-1", externalOrgId: "org-a", proxyUrl: "http://p:1" };

describe.skipIf(!RUN)("OrgAccountStore", () => {
  beforeAll(async () => {
    process.env.SESSION_ENC_KEY ??= Buffer.alloc(32, 7).toString("base64");
    env = await startRegistryTestDb(["A", "B"]);
    store = new OrgAccountStore(env.db);
  }, 180_000);
  afterAll(async () => stopRegistryTestDb(env));

  it("enrolls unverified and returns the same row when enrolled again", async () => {
    const first = await store.enroll(enrollA);
    expect(first).toMatchObject({ externalOrgId: "org-a", health: "unverified", proxyUrl: "http://p:1" });
    expect((await store.enroll(enrollA)).id).toBe(first.id);
  });

  it("does not let tenant B read or delete tenant A's account", async () => {
    const a = await store.enroll(enrollA);
    expect(await store.get("B", a.id)).toBeNull();
    expect(await store.remove("B", a.id)).toBe(0);
    expect(await store.get("A", a.id)).not.toBeNull();
  });

  it("keeps the account out of the shared pool", async () => {
    await store.enroll(enrollA);
    expect(await new AccountStore(env.db).listMeta("A", "instagram")).toEqual([]);
  });

  it("binds the session blob to its row id", async () => {
    const a = await store.enroll(enrollA);
    const [row] = await env.db.select().from(platformAccounts).where(eq(platformAccounts.id, a.id));
    expect(openJson(row!.storageStateEncrypted, accountStateBinding("A", a.id))).toEqual({ cookies: [], origins: [] });
    expect(() => openJson(row!.storageStateEncrypted, accountStateBinding("A", "another-row"))).toThrow();
    expect(() => openJson(row!.storageStateEncrypted, accountStateBinding("B", a.id))).toThrow();
  });

  it("answers null for a malformed id instead of a database error", async () => {
    expect(await store.get("A", "not-a-uuid")).toBeNull();
  });

  it("saves and reads a session only for its own tenant", async () => {
    const a = await store.enroll({ ...enrollA, label: "hs:org-a:dm-3" });
    const state = { cookies: [{ name: "sessionid", value: "s" }], origins: [] } as never;
    expect(await store.saveSession("B", a.id, state)).toBe(0);
    expect(await store.saveSession("A", a.id, state)).toBe(1);
    expect(await store.getSession("A", a.id)).toEqual(state);
    expect(await store.getSession("B", a.id)).toBeNull();
  });

  it("records a verify outcome and the Instagram user id", async () => {
    const a = await store.enroll({ ...enrollA, label: "hs:org-a:dm-4" });
    await store.markVerified("B", a.id, { ok: true, now: 1_000, cooldownMs: 0, platformUserId: "99" });
    expect((await store.get("A", a.id))!.health).toBe("unverified");
    await store.markVerified("A", a.id, { ok: true, now: 1_000, cooldownMs: 0, platformUserId: "99" });
    expect(await store.get("A", a.id)).toMatchObject({ health: "healthy", platformUserId: "99", lastOkAt: 1_000 });
    await store.markVerified("A", a.id, { ok: false, now: 2_000, cooldownMs: 500 });
    expect(await store.get("A", a.id)).toMatchObject({ health: "cooling", cooldownUntil: 2_500 });
  });

  it("lets one holder at a time take an account lock", async () => {
    let inner: unknown;
    const outer = await store.withLock("acc:x", async () => {
      inner = await new OrgAccountStore(env.db).withLock("acc:x", async () => "second");
      return "first";
    });
    expect(outer).toEqual({ busy: false, value: "first" });
    expect(inner).toEqual({ busy: true });
    expect(await store.withLock("acc:x", async () => "again")).toEqual({ busy: false, value: "again" });
  });

  it("marks a login wall as needing a new login", async () => {
    const a = await store.enroll({ ...enrollA, label: "hs:org-a:dm-5" });
    await store.markVerified("A", a.id, { ok: true, now: 1, cooldownMs: 0 });
    await store.markLoginRequired("A", a.id);
    expect((await store.get("A", a.id))!.health).toBe("unverified");
  });

  it("keeps the geo its exit was filled with", async () => {
    const a = await store.enroll({ ...enrollA, label: "hs:org-a:dm-6", proxyGeo: { country: "us", city: "austin" } });
    expect(a.proxyGeo).toEqual({ country: "us", city: "austin" });
    expect(await store.get("A", a.id)).toMatchObject({ proxyGeo: { country: "us", city: "austin" } });
  });

  it("records the verified username, only for its own tenant", async () => {
    const a = await store.enroll({ ...enrollA, label: "hs:org-a:dm-8" });
    await store.markVerified("B", a.id, { ok: true, now: 1, cooldownMs: 0, platformUsername: "intruder" });
    expect((await store.get("A", a.id))!.platformUsername).toBeUndefined();
    await store.markVerified("A", a.id, { ok: true, now: 1, cooldownMs: 0, platformUserId: "9", platformUsername: "acme" });
    expect(await store.get("A", a.id)).toMatchObject({ platformUserId: "9", platformUsername: "acme" });
  });

  it("refreshes the session without touching health, and only for its own tenant", async () => {
    const a = await store.enroll({ ...enrollA, label: "hs:org-a:dm-7" });
    await store.markVerified("A", a.id, { ok: true, now: 1, cooldownMs: 0 });
    const fresh = { cookies: [{ name: "sessionid", value: "rotated" }], origins: [] } as never;
    expect(await store.refreshSession("B", a.id, fresh)).toBe(0);
    expect(await store.getSession("A", a.id)).toEqual({ cookies: [], origins: [] });
    expect(await store.refreshSession("A", a.id, fresh)).toBe(1);
    expect(await store.getSession("A", a.id)).toEqual(fresh);
    expect((await store.get("A", a.id))!.health).toBe("healthy");
  });

  it("deletes the row for its own tenant", async () => {
    const a = await store.enroll({ ...enrollA, label: "hs:org-a:dm-2" });
    expect(await store.remove("A", a.id)).toBe(1);
    expect(await store.get("A", a.id)).toBeNull();
  });
});
