import { createHash } from "node:crypto";
import { and, eq, gt, isNotNull, isNull } from "@hypercrawl/db/orm";
import { getDb, apiKeys, users, tenants, type Db } from "@hypercrawl/db";
import { generateApiKey, hashApiKey } from "./api-keys.js";

export type NebosOwner = { tenantId: string; actorId: string };
export function brokerOwner(owner: NebosOwner) {
  if (![owner.tenantId, owner.actorId].every((value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value))) {
    throw new Error("invalid_owner");
  }
  return { tenantId: `nebos:${owner.tenantId}`, userId: `nebos:${owner.tenantId}:${owner.actorId}` };
}

/** Live authorization applies to both REST and MCP uses of broker credentials. */
export async function authorizeNebosOwner(owner: NebosOwner): Promise<boolean> {
  const token = process.env.HYPERCRAWL_PROVISIONING_TOKEN;
  const endpoint = process.env.HYPERCRAWL_NEBOS_AUTHORIZATION_URL;
  if (!token || !endpoint) return false;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "https:" && !(process.env.NODE_ENV === "test" && url.hostname === "127.0.0.1")) return false;
    const response = await fetch(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(3000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(owner),
    });
    return response.ok && (await response.json() as { active?: boolean }).active === true;
  } catch { return false; }
}

/** Reserved identities are never reassigned to an existing standalone account. */
export class NebosCredentialStore {
  constructor(private readonly injectedDb?: Db) {}
  private get db() { return this.injectedDb ?? getDb(); }
  async create(owner: NebosOwner, name: string, requestId: string, neverExpires = false) {
    const identity = brokerOwner(owner);
    if (typeof name !== "string" || !name.trim() || name.trim().length > 80 || typeof neverExpires !== "boolean" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) throw new Error("invalid_input");
    const hash = createHash("sha256").update(JSON.stringify([identity.userId, requestId])).digest("hex");
    const id = `${hash.slice(0,8)}-${hash.slice(8,12)}-4${hash.slice(13,16)}-a${hash.slice(17,20)}-${hash.slice(20,32)}`;
    const key = generateApiKey();
    const expiresAt = neverExpires ? null : new Date(Date.now() + 30 * 86400_000);
    return this.db.transaction(async (tx) => {
      await tx.insert(tenants).values({ id: identity.tenantId, name: "NEBOS workspace", slug: identity.tenantId }).onConflictDoNothing();
      const [tenant] = await tx.select({ id: tenants.id }).from(tenants).where(and(eq(tenants.id, identity.tenantId), isNull(tenants.deletedAt)));
      if (!tenant) throw new Error("inactive_workspace");
      const emailId = createHash("sha256").update(identity.userId).digest("hex");
      await tx.insert(users).values({ id: identity.userId, email: `${emailId}@nebos.invalid`, activeTenantId: identity.tenantId }).onConflictDoNothing();
      const [row] = await tx.insert(apiKeys).values({ id, ...identity, keyHash: hashApiKey(key), name: name.trim(), permissions: ["mcp"], expiresAt }).onConflictDoNothing().returning({ id: apiKeys.id, name: apiKeys.name, createdAt: apiKeys.createdAt, expiresAt: apiKeys.expiresAt });
      if (!row) return { duplicate: true as const, id };
      return { ...row, key, duplicate: false as const };
    });
  }
  async list(owner: NebosOwner) {
    const identity = brokerOwner(owner);
    return this.db.select({ id: apiKeys.id, name: apiKeys.name, isActive: apiKeys.isActive, createdAt: apiKeys.createdAt, lastUsedAt: apiKeys.lastUsedAt, expiresAt: apiKeys.expiresAt }).from(apiKeys).where(and(eq(apiKeys.tenantId, identity.tenantId), eq(apiKeys.userId, identity.userId)));
  }
  async revoke(owner: NebosOwner, id?: string) {
    const identity = brokerOwner(owner);
    const rows = await this.db.update(apiKeys).set({ isActive: false }).where(and(eq(apiKeys.tenantId, identity.tenantId), eq(apiKeys.userId, identity.userId), id ? eq(apiKeys.id,id) : undefined)).returning({ id: apiKeys.id });
    return !id || rows.length > 0;
  }
  async makePermanent(owner: NebosOwner, id: string) {
    const identity = brokerOwner(owner);
    const rows = await this.db.update(apiKeys).set({ expiresAt: null }).where(and(
      eq(apiKeys.id, id), eq(apiKeys.tenantId, identity.tenantId), eq(apiKeys.userId, identity.userId),
      eq(apiKeys.isActive, true), isNotNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, new Date()),
    )).returning({ id: apiKeys.id });
    return rows.length > 0;
  }
}
