/**
 * API key store — the tenant-resolution boundary for machine callers (the REST
 * façade, NEBOS, Trigger.dev). A raw key is `hc_<48 hex>`; only its sha256 hash
 * is stored. `resolveTenant` maps a presented key to its tenant, and every
 * negative path fails CLOSED (null) — never a fallback tenant. Backed by the
 * SERVICE client (BYPASSRLS); this store IS how tenant is derived, so it cannot
 * itself run under a tenant context.
 */

import { authorizeNebosOwner } from "./nebos-credentials.js";
import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { getDb, apiKeys, users, tenants, type Db } from "@hypercrawl/db";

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

const BROKER_KEY_LIFETIME_MS = 30 * 86400_000;
const BROKER_KEY_RENEW_WINDOW_MS = 14 * 86400_000;

export interface ResolvedTenant {
  tenantId: string;
  userId: string;
  permissions: string[];
}

export interface CreateApiKeyInput {
  userId: string;
  name: string;
  permissions?: string[];
  expiresAt?: Date;
}

export class ApiKeyStore {
  private _db: Db | undefined;

  constructor(db?: Db) {
    this._db = db;
  }

  private get db(): Db {
    if (!this._db) this._db = getDb();
    return this._db;
  }

  /**
   * Mint a new API key for a tenant. Returns the RAW key (shown once — only its
   * hash is stored) and the row id.
   */
  async create(tenantId: string, input: CreateApiKeyInput): Promise<{ apiKey: string; id: string }> {
    const apiKey = generateApiKey();
    const [row] = await this.db
      .insert(apiKeys)
      .values({
        keyHash: hashApiKey(apiKey),
        tenantId,
        userId: input.userId,
        name: input.name,
        permissions: input.permissions ?? [],
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      })
      .returning({ id: apiKeys.id });
    return { apiKey, id: row!.id };
  }

  /**
   * Resolve a raw key to its tenant, or null. Fails CLOSED on every negative
   * path: unknown key, inactive key, or expired key. On success, best-effort
   * stamps last_used_at (a stamp failure never fails the resolution).
   */
  async resolveTenant(rawKey: string, now: Date = new Date()): Promise<ResolvedTenant | null> {
    const keyHash = hashApiKey(rawKey);
    const rows = await this.db
      .select({
        id: apiKeys.id,
        tenantId: apiKeys.tenantId,
        userId: apiKeys.userId,
        permissions: apiKeys.permissions,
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

    const brokerKey = row.tenantId.startsWith("nebos:") || row.userId.startsWith("nebos:");
    if (brokerKey) {
      const match = /^nebos:([A-Za-z0-9_-]{1,128}):([A-Za-z0-9_-]{1,128})$/.exec(row.userId);
      if (!match || row.tenantId !== `nebos:${match[1]}` ||
          !await authorizeNebosOwner({ tenantId: match[1]!, actorId: match[2]! })) return null;

      // A successful, currently authorized use renews a personal broker key
      // before it expires. Keep the 30-day idle limit and never revive a key
      // that was revoked or expired while this request was in flight.
      if (row.expiresAt && row.expiresAt.getTime() <= now.getTime() + BROKER_KEY_RENEW_WINDOW_MS) {
        try {
          await this.db.update(apiKeys)
            .set({ expiresAt: new Date(now.getTime() + BROKER_KEY_LIFETIME_MS), lastUsedAt: now })
            .where(and(
              eq(apiKeys.id, row.id), eq(apiKeys.isActive, true),
              gt(apiKeys.expiresAt, now), lte(apiKeys.expiresAt, new Date(now.getTime() + BROKER_KEY_RENEW_WINDOW_MS)),
            ));
        } catch {
          // A transient renewal failure must not block a still-valid request.
          // The next authenticated call retries while the key remains valid.
        }
      }
    }

    // Best-effort usage stamp — fire-and-forget so it never adds a write
    // round-trip to the hot auth path, and never fails the resolution.
    void this.db
      .update(apiKeys)
      .set({ lastUsedAt: now })
      .where(and(eq(apiKeys.id, row.id)))
      .catch(() => {});

    return {
      tenantId: row.tenantId,
      userId: row.userId,
      permissions: (row.permissions as string[] | null) ?? [],
    };
  }

  /** Resolve a verified Firebase UID through the existing server-owned tenant assignment. */
  async resolveUserTenant(uid: string): Promise<string | null> {
    const [row] = await this.db
      .select({ tenantId: tenants.id })
      .from(users)
      .innerJoin(tenants, eq(users.activeTenantId, tenants.id))
      .where(and(eq(users.id, uid), isNull(tenants.deletedAt)))
      .limit(1);
    return row?.tenantId ?? null;
  }

  /** Revoke a key by id (tenant-scoped). Sets is_active = false. */
  async revoke(tenantId: string, id: string): Promise<void> {
    await this.db
      .update(apiKeys)
      .set({ isActive: false })
      .where(and(eq(apiKeys.tenantId, tenantId), eq(apiKeys.id, id)));
  }

  /** List a tenant's keys (metadata only — never the hash). */
  async list(
    tenantId: string
  ): Promise<Array<{ id: string; name: string; isActive: boolean; lastUsedAt: Date | null; expiresAt: Date | null }>> {
    return this.db
      .select({
        id: apiKeys.id,
        name: apiKeys.name,
        isActive: apiKeys.isActive,
        lastUsedAt: apiKeys.lastUsedAt,
        expiresAt: apiKeys.expiresAt,
      })
      .from(apiKeys)
      .where(eq(apiKeys.tenantId, tenantId))
      .orderBy(sql`${apiKeys.createdAt} DESC`);
  }
}
