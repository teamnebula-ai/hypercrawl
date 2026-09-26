/**
 * ApiKeyStore tests — against an EPHEMERAL Postgres (testcontainers).
 *
 * This is the tenant-resolution security boundary: a raw API key must map to
 * exactly its tenant, and every negative path (unknown / inactive / expired key)
 * must fail CLOSED (null), never fall back to another tenant. The stored value is
 * the sha256 hash, never the raw key.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { ApiKeyStore, hashApiKey } from "./api-keys.js";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "./test-helpers.js";

const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let store: ApiKeyStore;

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["local", "other"]);
    store = new ApiKeyStore(env.db);
  }, 180_000);

  afterAll(async () => {
    await stopRegistryTestDb(env);
  });
}

describe.skipIf(!RUN)("ApiKeyStore (tenant resolution boundary)", () => {
  it("create returns a prefixed raw key that resolves to its tenant", async () => {
    const { apiKey } = await store.create("local", { userId: "user-local", name: "nebos" });
    expect(apiKey).toMatch(/^hc_[0-9a-f]{48}$/);
    const resolved = await store.resolveTenant(apiKey);
    expect(resolved).not.toBeNull();
    expect(resolved!.tenantId).toBe("local");
    expect(resolved!.userId).toBe("user-local");
  });

  it("stores the sha256 hash, never the raw key", async () => {
    const { apiKey } = await store.create("local", { userId: "user-local", name: "hashed" });
    const rows = await env.admin.query("SELECT key_hash FROM api_keys WHERE key_hash = $1", [
      hashApiKey(apiKey),
    ]);
    expect(rows.rows).toHaveLength(1);
    const raw = await env.admin.query("SELECT 1 FROM api_keys WHERE key_hash = $1", [apiKey]);
    expect(raw.rows).toHaveLength(0); // the raw key is never a stored value
  });

  it("resolves null for an unknown key (fail closed)", async () => {
    expect(await store.resolveTenant("hc_deadbeef")).toBeNull();
  });

  it("resolves null for an inactive key", async () => {
    const { apiKey, id } = await store.create("local", { userId: "user-local", name: "revoked" });
    await env.admin.query("UPDATE api_keys SET is_active = false WHERE id = $1", [id]);
    expect(await store.resolveTenant(apiKey)).toBeNull();
  });

  it("resolves null for an expired key", async () => {
    const past = new Date(Date.now() - 60_000);
    const { apiKey } = await store.create("local", {
      userId: "user-local",
      name: "expired",
      expiresAt: past,
    });
    expect(await store.resolveTenant(apiKey)).toBeNull();
  });

  it("honors a future expiry (still valid)", async () => {
    const future = new Date(Date.now() + 3_600_000);
    const { apiKey } = await store.create("other", {
      userId: "user-other",
      name: "valid",
      expiresAt: future,
    });
    const resolved = await store.resolveTenant(apiKey);
    expect(resolved!.tenantId).toBe("other");
    const [listed] = await store.list("other");
    expect(listed?.expiresAt?.getTime()).toBe(future.getTime());
  });

  it("mints distinct keys", async () => {
    const a = await store.create("local", { userId: "user-local", name: "a" });
    const b = await store.create("local", { userId: "user-local", name: "b" });
    expect(a.apiKey).not.toBe(b.apiKey);
  });
  it("resolves only existing non-deleted tenant assignments for verified users", async () => {
    expect(await store.resolveUserTenant("missing-user")).toBeNull();
    expect(await store.resolveUserTenant("user-local")).toBeNull();
    await env.admin.query("UPDATE users SET active_tenant_id = 'local' WHERE id = 'user-local'");
    expect(await store.resolveUserTenant("user-local")).toBe("local");
    await env.admin.query("UPDATE users SET active_tenant_id = 'missing-tenant' WHERE id = 'user-local'");
    expect(await store.resolveUserTenant("user-local")).toBeNull();
    await env.admin.query("UPDATE users SET active_tenant_id = 'other' WHERE id = 'user-local'");
    await env.admin.query("UPDATE tenants SET deleted_at = now() WHERE id = 'other'");
    expect(await store.resolveUserTenant("user-local")).toBeNull();
  });

  it("revokes the named key only within its owning tenant", async () => {
    const { apiKey, id } = await store.create("local", { userId: "user-local", name: "revoke-boundary" });
    await store.revoke("other", id);
    expect((await store.resolveTenant(apiKey))?.tenantId).toBe("local");
    await store.revoke("local", id);
    expect(await store.resolveTenant(apiKey)).toBeNull();
  });

  it("rejects keys belonging to a deleted tenant", async () => {
    const { apiKey } = await store.create("other", { userId: "user-other", name: "deleted-tenant" });
    await env.admin.query("UPDATE tenants SET deleted_at = now() WHERE id = 'other'");
    expect(await store.resolveTenant(apiKey)).toBeNull();
  });

});
