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
import { decryptJson } from "./crypto.js";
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
    expect(decryptJson(row!.storageStateEncrypted, a.id)).toEqual({ cookies: [], origins: [] });
    expect(() => decryptJson(row!.storageStateEncrypted, "another-row")).toThrow();
  });

  it("answers null for a malformed id instead of a database error", async () => {
    expect(await store.get("A", "not-a-uuid")).toBeNull();
  });

  it("deletes the row for its own tenant", async () => {
    const a = await store.enroll({ ...enrollA, label: "hs:org-a:dm-2" });
    expect(await store.remove("A", a.id)).toBe(1);
    expect(await store.get("A", a.id)).toBeNull();
  });
});
