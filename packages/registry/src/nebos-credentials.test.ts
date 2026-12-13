import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NebosCredentialStore, authorizeNebosOwner } from "./nebos-credentials.js";
import { ApiKeyStore } from "./api-keys.js";
import { startRegistryTestDb, stopRegistryTestDb, hasContainerRuntime, type RegistryTestEnv } from "./test-helpers.js";
let env: RegistryTestEnv;
let store: NebosCredentialStore;
const owner = { tenantId: "workspace-a", actorId: "actor-a" };
const RUN = hasContainerRuntime();
if (RUN) {
  beforeAll(async () => { env = await startRegistryTestDb([]); store = new NebosCredentialStore(env.db); },180000);
  afterAll(async () => { await stopRegistryTestDb(env); });
}
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
describe.skipIf(!RUN)("NEBOS credential broker", () => {
  it("creates a personal isolated key once, without returning stored secrets", async () => {
    const requestId = randomUUID();
    const created = await store.create(owner, "Desktop", requestId);
    expect(created.duplicate).toBe(false);
    if (created.duplicate) throw new Error("Unexpected duplicate");
    expect(created.key).toMatch(/^hc_[a-f0-9]{48}$/);
    expect(await store.create(owner, "Desktop", requestId)).toEqual({ duplicate: true, id: created.id });
    expect(await store.list({ ...owner, actorId:"actor-b" })).toEqual([]);
    expect(await store.list({ ...owner, tenantId:"workspace-b" })).toEqual([]);
    const listed = await store.list(owner);
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(created.key);
    expect(JSON.stringify(listed)).not.toContain("keyHash");
    expect(await store.revoke({ ...owner, actorId:"actor-b" }, created.id)).toBe(false);
    const resolver = new ApiKeyStore(env.db);
    expect(await resolver.resolveTenant(created.key)).toBeNull();
    vi.stubEnv("HYPERCRAWL_PROVISIONING_TOKEN", "test-only-broker");
    vi.stubEnv("HYPERCRAWL_NEBOS_AUTHORIZATION_URL", "https://nebos.test/api/internal/hypercrawl/authorize");
    const fetchMock = vi.fn(async () => Response.json({ active:true }));
    vi.stubGlobal("fetch", fetchMock);
    // Since key scopes, resolveTenant also returns the key id and its scopes. A broker
    // key holds all scopes; its "mcp" permission is what limits it.
    expect(await resolver.resolveTenant(created.key)).toEqual({ tenantId:"nebos:workspace-a", userId:"nebos:workspace-a:actor-a", permissions:["mcp"], scopes:["read", "run", "admin"], keyId:expect.any(String) });
    expect(fetchMock.mock.calls).toHaveLength(1);
    fetchMock.mockImplementation(async () => Response.json({ active:false }));
    expect(await resolver.resolveTenant(created.key)).toBeNull();
    fetchMock.mockImplementation(async () => Response.json({ active:true }));
    expect(await store.revoke(owner,created.id)).toBe(true);
    expect(await resolver.resolveTenant(created.key)).toBeNull();
  });
  it("rejects invalid identities and does not resurrect deleted workspaces", async () => {
    await expect(store.create({ ...owner, actorId:"wrong:actor" },"Test",randomUUID())).rejects.toThrow("invalid_owner");
    await env.admin.query("UPDATE tenants SET deleted_at=now() WHERE id=$1",["nebos:workspace-a"]);
    await expect(store.create(owner,"Test",randomUUID())).rejects.toThrow("inactive_workspace");
  });
  it("renews a personal key after authorized use, but not after denied use or expiry", async () => {
    vi.stubEnv("HYPERCRAWL_PROVISIONING_TOKEN", "test-only-broker");
    vi.stubEnv("HYPERCRAWL_NEBOS_AUTHORIZATION_URL", "https://nebos.test/api/internal/hypercrawl/authorize");
    const authorize = vi.fn(async () => Response.json({ active: true }));
    vi.stubGlobal("fetch", authorize);
    const created = await store.create({ tenantId: "renewal-space", actorId: "renewal-actor" }, "Agent", randomUUID());
    if (created.duplicate) throw new Error("Unexpected duplicate");
    const resolver = new ApiKeyStore(env.db);
    const initialExpiry = created.expiresAt!.getTime();
    const early = new Date(initialExpiry - 20 * 86400_000);
    expect(await resolver.resolveTenant(created.key, early)).not.toBeNull();
    expect((await store.list({ tenantId: "renewal-space", actorId: "renewal-actor" }))[0]?.expiresAt?.getTime()).toBe(initialExpiry);

    authorize.mockImplementation(async () => Response.json({ active: false }));
    const renewalTime = new Date(initialExpiry - 10 * 86400_000);
    expect(await resolver.resolveTenant(created.key, renewalTime)).toBeNull();
    expect((await store.list({ tenantId: "renewal-space", actorId: "renewal-actor" }))[0]?.expiresAt?.getTime()).toBe(initialExpiry);

    authorize.mockImplementation(async () => Response.json({ active: true }));
    expect(await resolver.resolveTenant(created.key, renewalTime)).not.toBeNull();
    const renewedExpiry = (await store.list({ tenantId: "renewal-space", actorId: "renewal-actor" }))[0]?.expiresAt;
    expect(renewedExpiry?.getTime()).toBe(renewalTime.getTime() + 30 * 86400_000);
    expect(await resolver.resolveTenant(created.key, new Date(renewedExpiry!.getTime() + 1))).toBeNull();
    expect((await store.list({ tenantId: "renewal-space", actorId: "renewal-actor" }))[0]?.expiresAt?.getTime()).toBe(renewedExpiry?.getTime());
  });
  it("creates permanent keys and converts only active unexpired keys owned by the caller", async () => {
    const scopedOwner = { tenantId: "permanent-space", actorId: "owner" };
    const permanent = await store.create(scopedOwner, "Permanent", randomUUID(), true);
    if (permanent.duplicate) throw new Error("Unexpected duplicate");
    expect(permanent.expiresAt).toBeNull();
    expect(await store.makePermanent(scopedOwner, permanent.id)).toBe(false);
    const expiring = await store.create(scopedOwner, "Expiring", randomUUID());
    if (expiring.duplicate) throw new Error("Unexpected duplicate");
    expect(await store.makePermanent({ ...scopedOwner, actorId: "other" }, expiring.id)).toBe(false);
    expect(await store.makePermanent(scopedOwner, expiring.id)).toBe(true);
    expect((await store.list(scopedOwner)).find(key => key.id === expiring.id)?.expiresAt).toBeNull();
    const revoked = await store.create(scopedOwner, "Revoked", randomUUID());
    if (revoked.duplicate) throw new Error("Unexpected duplicate");
    await store.revoke(scopedOwner, revoked.id);
    expect(await store.makePermanent(scopedOwner, revoked.id)).toBe(false);
    const expired = await store.create(scopedOwner, "Expired", randomUUID());
    if (expired.duplicate) throw new Error("Unexpected duplicate");
    await env.admin.query("UPDATE hypercrawl.api_keys SET expires_at = now() - interval '1 day' WHERE id = $1", [expired.id]);
    expect(await store.makePermanent(scopedOwner, expired.id)).toBe(false);
  });
});
describe("NEBOS live authorization", () => {
  it("fails closed on missing config, network error, non-200, and redirects", async () => {
    vi.stubEnv("HYPERCRAWL_PROVISIONING_TOKEN", "");
    expect(await authorizeNebosOwner(owner)).toBe(false);
    vi.stubEnv("HYPERCRAWL_PROVISIONING_TOKEN", "test-only");
    vi.stubEnv("HYPERCRAWL_NEBOS_AUTHORIZATION_URL", "https://nebos.test/authorize");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await authorizeNebosOwner(owner)).toBe(false);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({active:true},{status:403})));
    expect(await authorizeNebosOwner(owner)).toBe(false);
    vi.stubEnv("HYPERCRAWL_NEBOS_AUTHORIZATION_URL", "http://nebos.test/authorize");
    expect(await authorizeNebosOwner(owner)).toBe(false);
  });
});
