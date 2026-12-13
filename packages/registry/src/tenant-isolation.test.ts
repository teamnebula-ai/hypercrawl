/**
 * Store-level tenant isolation on the PRODUCTION path: stores constructed without
 * a client run each call inside withTenantContext as hypercrawl_app, through the
 * real restricted runtime login. Plus key scopes and credential re-encryption.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { registryEntries, withTenantContext } from "@hypercrawl/db";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";
import { Registry } from "./store.js";
import { SessionStore } from "./sessions.js";
import { AccountStore } from "./accounts.js";
import { OrgAccountStore } from "./org-accounts.js";
import { SnapshotStore } from "./snapshots.js";
import { InstagramReceiptStore } from "./instagram-receipts.js";
import { ApiKeyStore, normalizeScopes } from "./api-keys.js";
import { encryptJson, decryptJson, isCurrentBlob, loadKeyring } from "./crypto.js";
import { reencryptAll } from "./reencrypt.js";
import { inTenant } from "./tenant-db.js";

const RUN = hasContainerRuntime();
let env: RuntimeTestEnv | undefined;
const LEGACY_KEY = randomBytes(32).toString("hex");
const state = (v: string) => ({ cookies: [{ name: "sessionid", value: v, domain: ".example.com", path: "/" }], origins: [] }) as never;
const template = (domain: string) => ({
  domain, url_pattern: "/*", template_version: "1.0.0", version: 1, hit_count: 0,
  created_at: new Date().toISOString(), updated_at: new Date().toISOString(), tools: [],
}) as never;

if (RUN) {
  beforeAll(async () => {
    process.env.SESSION_ENC_KEY = LEGACY_KEY;
    delete process.env.HYPERCRAWL_ENC_KEYS;
    env = await startRuntimeTestDb(["A", "B"]);
  }, 240_000);
  afterAll(async () => {
    await stopRuntimeTestDb(env);
    delete process.env.SESSION_ENC_KEY;
    delete process.env.HYPERCRAWL_ENC_KEYS;
  });
}

describe.skipIf(!RUN)("default stores run as the RLS-bound app role", () => {
  it("execute as hypercrawl_app with the request tenant set", async () => {
    const who = await inTenant(undefined, "A", async (db) =>
      (await db.execute<{ role: string; tenant: string }>(sql`SELECT current_user AS role, current_setting('app.current_tenant_id') AS tenant`)).rows[0]);
    expect(who).toEqual({ role: "hypercrawl_app", tenant: "A" });
  });

  it("fail closed without a tenant", async () => {
    await expect(withTenantContext("", async () => 1)).rejects.toThrow(/tenantId/);
    await expect(new Registry().listAll("")).rejects.toThrow(/tenantId/);
    await expect(new SessionStore().listSessions("   ")).rejects.toThrow(/tenantId/);
  });

  it("confine a query that forgets its tenant filter", async () => {
    await new Registry().upsert("A", template("leak-a.test"));
    await new Registry().upsert("B", template("leak-b.test"));
    const seen = await withTenantContext("A", async (tx) => tx.select({ t: registryEntries.tenantId }).from(registryEntries));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => r.t === "A")).toBe(true);
  });

  it("Registry: B never reads A's templates", async () => {
    const reg = new Registry();
    await reg.upsert("A", template("only-a.test"));
    expect(await reg.get("A", "only-a.test", "/*")).not.toBeNull();
    expect(await reg.get("B", "only-a.test", "/*")).toBeNull();
    expect(await reg.delete("B", "only-a.test", "/*")).toBe(0);
  });

  it("SessionStore: B sees no A login, and a blob copied to B does not decrypt there", async () => {
    const store = new SessionStore();
    await store.putSession("A", "example.com", state("a-secret"));
    expect((await store.getSessions("A", "example.com"))[0]?.state).toEqual(state("a-secret"));
    expect(await store.getSessions("B", "example.com")).toEqual([]);
    expect(await store.listSessions("B")).toEqual([]);
    expect(await store.deleteSession("B", "example.com")).toBe(0);
    await env!.admin.query(`INSERT INTO hypercrawl.sessions(tenant_id, domain, account, storage_state_encrypted)
      SELECT 'B', domain, account, storage_state_encrypted FROM hypercrawl.sessions WHERE tenant_id = 'A' AND domain = 'example.com'`);
    expect(await store.getSessions("B", "example.com")).toEqual([]);
    // The planted copy is not B's credential; remove it so later suites see clean data.
    await env!.admin.query("DELETE FROM hypercrawl.sessions WHERE tenant_id = 'B' AND domain = 'example.com'");
  });

  it("AccountStore and OrgAccountStore: no cross-tenant read, write or delete", async () => {
    const pool = new AccountStore();
    await pool.put({ tenantId: "A", platform: "instagram", label: "a1", storageState: state("acct"), proxyUrl: "http://u:pw@proxy.test:1" });
    const [meta] = await pool.listAllMeta("A");
    expect(meta?.proxyUrl).toBe("http://u:pw@proxy.test:1");
    expect(await pool.getState("A", meta!.id)).toEqual(state("acct"));
    expect(await pool.listAllMeta("B")).toEqual([]);
    expect(await pool.getState("B", meta!.id)).toBeNull();
    expect(await pool.deleteAccount("B", "instagram", "a1")).toBe(0);
    // A second put updates the same row (re-sealed to the same id).
    await pool.put({ tenantId: "A", platform: "instagram", label: "a1", storageState: state("acct2") });
    expect(await pool.getState("A", meta!.id)).toEqual(state("acct2"));

    const org = new OrgAccountStore();
    const acct = await org.enroll({ tenantId: "A", platform: "instagram", label: "org-a", externalOrgId: "o1", proxyUrl: "http://p:q@proxy.test:2" });
    expect(await org.get("B", acct.id)).toBeNull();
    expect(await org.saveSession("B", acct.id, state("x"))).toBe(0);
    expect(await org.remove("B", acct.id)).toBe(0);
    expect((await org.get("A", acct.id))?.proxyUrl).toBe("http://p:q@proxy.test:2");

    const receipts = new InstagramReceiptStore();
    expect(await receipts.reserve({ tenantId: "A", accountId: acct.id, key: "k1", requestHash: "h", action: "like", target: "t" })).toBe(true);
    expect(await receipts.get("B", "k1")).toBeNull();
    expect(await receipts.release("B", "k1")).toBe(0);
  });

  it("SnapshotStore: B never reads A's baselines", async () => {
    const snaps = new SnapshotStore();
    await snaps.saveSnapshot("A", { streamKey: "s1", intent: "markdown", seedUrl: "https://a.test", hashes: { "https://a.test": "h" } });
    expect(await snaps.loadSnapshot("A", "s1")).not.toBeNull();
    expect(await snaps.loadSnapshot("B", "s1")).toBeNull();
    expect(await snaps.deleteSnapshot("B", "s1")).toBe(0);
  });
});

describe.skipIf(!RUN)("API key scopes", () => {
  it("stores scopes, resolves them with the key id, and keeps management inside the tenant", async () => {
    const keys = new ApiKeyStore();
    const { apiKey, id } = await keys.create("A", { userId: "user-A", name: "reader", scopes: ["read"] });
    expect(await keys.resolveTenant(apiKey)).toMatchObject({ tenantId: "A", scopes: ["read"], keyId: id });
    expect((await keys.list("B")).some((k) => k.id === id)).toBe(false);
    expect((await keys.list("A")).find((k) => k.id === id)?.scopes).toEqual(["read"]);
    await keys.revoke("B", id);
    expect(await keys.resolveTenant(apiKey)).not.toBeNull();
    await keys.revoke("A", id);
    expect(await keys.resolveTenant(apiKey)).toBeNull();
  });

  it("defaults new keys and migrated pre-scope keys to full scopes", async () => {
    const keys = new ApiKeyStore();
    const full = await keys.create("B", { userId: "user-B", name: "full" });
    expect((await keys.resolveTenant(full.apiKey))?.scopes).toEqual(["read", "run", "admin"]);
    const raw = `hc_${"c".repeat(48)}`;
    const { createHash } = await import("node:crypto");
    await env!.admin.query("INSERT INTO hypercrawl.api_keys(key_hash, tenant_id, user_id, name) VALUES ($1, 'A', 'user-A', 'legacy')",
      [createHash("sha256").update(raw).digest("hex")]);
    expect((await keys.resolveTenant(raw))?.scopes).toEqual(["read", "run", "admin"]);
  });

  it("rejects unknown scopes in code and in the database", async () => {
    expect(() => normalizeScopes(["read", "root"])).toThrow(/root/);
    expect(normalizeScopes(["admin", "read", "read"])).toEqual(["read", "admin"]);
    await expect(env!.admin.query("UPDATE hypercrawl.api_keys SET scopes = '{root}'")).rejects.toMatchObject({ code: "23514" });
  });
});

describe.skipIf(!RUN)("credential re-encryption and rotation", () => {
  it("upgrades legacy blobs, rotates to a new key id, and can roll back to the legacy format", async () => {
    // A v1 session written by the previous release (no AAD, SESSION_ENC_KEY).
    await env!.admin.query("INSERT INTO hypercrawl.sessions(tenant_id, domain, account, storage_state_encrypted) VALUES ('A', 'legacy.test', '', $1)",
      [encryptJson(state("old"))]);
    await env!.admin.query("INSERT INTO hypercrawl.webhooks(tenant_id, event, url, secret) VALUES ('A', 'run.failed', 'https://h.test', 'plain-secret')");
    const store = new SessionStore();
    expect((await store.getSessions("A", "legacy.test"))[0]?.state).toEqual(state("old"));

    const first = await reencryptAll(env!.db);
    expect(first.sessions.failed + first.accountStates.failed + first.accountProxies.failed + first.webhookSecrets.failed).toBe(0);
    expect(first.webhookSecrets.rewritten).toBeGreaterThan(0);
    const blob = async () => (await env!.admin.query("SELECT storage_state_encrypted AS b FROM hypercrawl.sessions WHERE domain = 'legacy.test'")).rows[0].b as Buffer;
    expect(isCurrentBlob(await blob())).toBe(true);
    expect((await env!.admin.query("SELECT secret FROM hypercrawl.webhooks WHERE url = 'https://h.test'")).rows[0].secret).toMatch(/^hcenc:/);
    expect((await reencryptAll(env!.db, { dryRun: true })).sessions.rewritten).toBe(0);

    // Rotate: new key first, old key kept for reading.
    const next = randomBytes(32).toString("hex");
    process.env.HYPERCRAWL_ENC_KEYS = `k1:${next}`;
    expect(loadKeyring().entries.map((e) => e.kid)).toEqual(["k1", "k0"]);
    expect(isCurrentBlob(await blob())).toBe(false);
    await reencryptAll(env!.db);
    expect(isCurrentBlob(await blob())).toBe(true);
    expect((await store.getSessions("A", "legacy.test"))[0]?.state).toEqual(state("old"));
    expect((await store.getSessions("A", "example.com"))[0]?.state).toEqual(state("a-secret"));

    // Rollback: back to v1 so the previous release reads it.
    await reencryptAll(env!.db, { toLegacy: true });
    expect(decryptJson(await blob())).toEqual(state("old"));
    expect((await env!.admin.query("SELECT secret FROM hypercrawl.webhooks WHERE url = 'https://h.test'")).rows[0].secret).toBe("plain-secret");
    delete process.env.HYPERCRAWL_ENC_KEYS;
  });
});
