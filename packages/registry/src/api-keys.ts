/**
 * API key store — the tenant-resolution boundary for machine callers (the REST
 * façade, MCP clients, schedulers). A raw key is `hc_<48 hex>`; only its sha256 hash
 * is stored. `resolveTenant` maps a presented key to its tenant, and every
 * negative path fails CLOSED (null) — never a fallback tenant. Backed by the
 * SERVICE client (BYPASSRLS) for `resolveTenant` only: that lookup IS how the
 * tenant is derived, so it cannot itself run under a tenant context. Management
 * (create, list, revoke) runs as the RLS-bound app role in the key's tenant.
 *
 * Every key carries coarse SCOPES (read, run, admin) next to the older
 * fine-grained `permissions` list; both must allow a request. Keys created
 * before scopes existed were migrated to all three.
 */

import { createHash, randomBytes } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { getDb, apiKeys, tenants, API_KEY_SCOPES, type ApiKeyScope, type Db } from "@hypercrawl/db";
import { inTenant } from "./tenant-db.js";

export { API_KEY_SCOPES, type ApiKeyScope };

/** Validate and normalize a scope list (deduped, canonical order). Throws on unknown scopes. */
export function normalizeScopes(scopes: readonly string[]): ApiKeyScope[] {
  const bad = scopes.filter((s) => !(API_KEY_SCOPES as readonly string[]).includes(s));
  if (bad.length) throw new Error(`unknown API key scope(s): ${bad.join(", ")} (allowed: ${API_KEY_SCOPES.join(", ")})`);
  return API_KEY_SCOPES.filter((s) => scopes.includes(s));
}

/**
 * sha256 hex of a raw API key — the only form ever persisted.
 *
 * Plain SHA-256 is CORRECT here, not a shortcut, and CodeQL's
 * js/insufficient-password-hash finding on this line is a false positive.
 * That rule targets human-chosen passwords, which have little entropy and so
 * need a deliberately slow KDF (bcrypt/argon2) to survive offline guessing.
 * These keys are not passwords: generateApiKey() below emits 24 CSPRNG bytes,
 * so there are 2^192 possibilities and brute force is not a threat model.
 * Using a slow KDF instead would add its cost to EVERY authenticated request
 * while buying nothing. Do not "upgrade" this without also changing how keys
 * are generated.
 */
export function hashApiKey(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

/** Generate a fresh raw API key: `hc_` + 24 random bytes as hex (48 chars). */
export function generateApiKey(): string {
  return `hc_${randomBytes(24).toString("hex")}`;
}


export interface ResolvedTenant {
  tenantId: string;
  userId: string;
  permissions: string[];
  /** Coarse scopes the key grants. */
  scopes: ApiKeyScope[];
  /** The key's row id (OAuth grants bind to it). */
  keyId: string;
}

export interface CreateApiKeyInput {
  userId: string;
  name: string;
  permissions?: string[];
  /** Coarse scopes; default all three (read, run, admin) for compatibility. */
  scopes?: readonly string[];
  expiresAt?: Date;
}

export class ApiKeyStore {
  private _db: Db | undefined;

  constructor(db?: Db) {
    this._db = db;
  }

  /** Service client: only for the hash lookup that derives the tenant. */
  private get service(): Db {
    if (!this._db) this._db = getDb();
    return this._db;
  }

  private scope<T>(tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> {
    return inTenant(this._db, tenantId, fn);
  }

  /**
   * Mint a new API key for a tenant. Returns the RAW key (shown once — only its
   * hash is stored) and the row id.
   */
  async create(tenantId: string, input: CreateApiKeyInput): Promise<{ apiKey: string; id: string }> {
    return this.scope(tenantId, async (db) => {
      const apiKey = generateApiKey();
      const scopes = normalizeScopes(input.scopes ?? API_KEY_SCOPES);
      const [row] = await db
        .insert(apiKeys)
        .values({
          keyHash: hashApiKey(apiKey),
          tenantId,
          userId: input.userId,
          name: input.name,
          permissions: input.permissions ?? [],
          scopes,
          ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
        })
        .returning({ id: apiKeys.id });
      return { apiKey, id: row!.id };
    });
  }

  /**
   * Resolve a raw key to its tenant, or null. Fails CLOSED on every negative
   * path: unknown key, inactive key, or expired key. On success, best-effort
   * stamps last_used_at (a stamp failure never fails the resolution).
   */
  async resolveTenant(rawKey: string, now: Date = new Date()): Promise<ResolvedTenant | null> {
    const keyHash = hashApiKey(rawKey);
    const rows = await this.service
      .select({
        id: apiKeys.id,
        tenantId: apiKeys.tenantId,
        userId: apiKeys.userId,
        permissions: apiKeys.permissions,
        scopes: apiKeys.scopes,
        isActive: apiKeys.isActive,
        expiresAt: apiKeys.expiresAt,
      })
      .from(apiKeys)
      .innerJoin(tenants, eq(apiKeys.tenantId, tenants.id))
      .where(and(eq(apiKeys.keyHash, keyHash), isNull(tenants.deletedAt)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    if (!row.isActive) return null;
    if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return null;

    // Best-effort usage stamp — fire-and-forget so it never adds a write
    // round-trip to the hot auth path, and never fails the resolution.
    void this.service
      .update(apiKeys)
      .set({ lastUsedAt: now })
      .where(and(eq(apiKeys.id, row.id)))
      .catch(() => {});

    return {
      tenantId: row.tenantId,
      userId: row.userId,
      permissions: (row.permissions as string[] | null) ?? [],
      scopes: normalizeScopes(row.scopes ?? []),
      keyId: row.id,
    };
  }

  /** Revoke a key by id (tenant-scoped). Sets is_active = false. */
  async revoke(tenantId: string, id: string): Promise<void> {
    return this.scope(tenantId, async (db) => {
      await db
        .update(apiKeys)
        .set({ isActive: false })
        .where(and(eq(apiKeys.tenantId, tenantId), eq(apiKeys.id, id)));
    });
  }

  /** List a tenant's keys (metadata only — never the hash). */
  async list(
    tenantId: string
  ): Promise<Array<{ id: string; name: string; isActive: boolean; scopes: ApiKeyScope[]; lastUsedAt: Date | null; expiresAt: Date | null }>> {
    return this.scope(tenantId, async (db) => {
      return db
        .select({
          id: apiKeys.id,
          name: apiKeys.name,
          isActive: apiKeys.isActive,
          scopes: apiKeys.scopes,
          lastUsedAt: apiKeys.lastUsedAt,
          expiresAt: apiKeys.expiresAt,
        })
        .from(apiKeys)
        .where(eq(apiKeys.tenantId, tenantId))
        .orderBy(sql`${apiKeys.createdAt} DESC`);
    });
  }
}
