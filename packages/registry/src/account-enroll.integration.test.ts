/**
 * Enrolling an account must produce one the pool can SELECT. Regression test for
 * a deadlock shipped and caught the same day: the REST enroll route created the
 * row with put()'s default health, which is "unverified", and isEligible()
 * excludes everything that is not healthy or cooling -- so selectAccount() never
 * returned it, and the only thing that promotes unverified -> healthy is markOk
 * after a successful capture, which never ran because the account was never
 * selected. An enrolled account was permanently unusable.
 *
 * The fix is that REST enrol writes health "healthy" explicitly (it trusts the
 * session the caller asserts works; the pool demotes it on the first real
 * failure). This test pins BOTH facts at the store+pool boundary so the deadlock
 * cannot return: an unverified account is not selectable, a healthy one is.
 *
 * Postgres-backed, so it runs only where a container runtime exists.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { AccountStore } from "./accounts.js";
import { selectAccount, type PoolAccount } from "@hypercrawl/platforms";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "./test-helpers.js";

const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let store: AccountStore;

const STATE = { cookies: [{ name: "sessionid", value: "x" }], origins: [] };

if (RUN) {
  beforeAll(async () => {
    // SESSION_ENC_KEY is required for put() to encrypt the storageState.
    process.env.SESSION_ENC_KEY ??= Buffer.alloc(32, 7).toString("base64");
    env = await startRegistryTestDb(["local", "other"]);
    store = new AccountStore(env.db);
  }, 180_000);
  afterAll(async () => {
    await stopRegistryTestDb(env);
  });
}

async function metas(platform: string): Promise<PoolAccount[]> {
  return (await store.listMeta("local", platform)) as unknown as PoolAccount[];
}

describe.skipIf(!RUN)("account enrolment is immediately selectable", () => {
  it("an account put WITHOUT a health (the default) is unverified and not selectable", async () => {
    await store.put({ tenantId: "local", platform: "tiktok", label: "default-health", storageState: STATE });
    const pool = await metas("tiktok");
    expect(pool).toHaveLength(1);
    expect(pool[0]!.health).toBe("unverified");
    // The deadlock: never selected, never promoted.
    expect(selectAccount(pool, "tiktok", Date.now())).toBeNull();
  });

  it("an account enrolled as healthy (what the REST route does) IS selected", async () => {
    await store.put({
      tenantId: "local",
      platform: "instagram",
      label: "enrolled",
      storageState: STATE,
      health: "healthy",
    });
    const pool = await metas("instagram");
    const chosen = selectAccount(pool, "instagram", Date.now());
    expect(chosen).not.toBeNull();
    expect(chosen!.label).toBe("enrolled");
  });

  it("round-trips through delete", async () => {
    await store.put({
      tenantId: "local",
      platform: "x",
      label: "temp",
      storageState: STATE,
      health: "healthy",
    });
    expect(selectAccount(await metas("x"), "x", Date.now())).not.toBeNull();
    const removed = await store.deleteAccount("local", "x", "temp");
    expect(removed).toBe(1);
    expect(selectAccount(await metas("x"), "x", Date.now())).toBeNull();
  });

  it("another tenant cannot remove this tenant's account", async () => {
    await store.put({
      tenantId: "local",
      platform: "linkedin",
      label: "kept",
      storageState: STATE,
      health: "healthy",
    });
    expect(await store.deleteAccount("other", "linkedin", "kept")).toBe(0);
    expect((await metas("linkedin")).map((a) => a.label)).toContain("kept");
  });
});
