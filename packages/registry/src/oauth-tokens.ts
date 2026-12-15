/**
 * OAuth 2.1 grant store for the HTTP MCP connector. Codes, access tokens and
 * refresh tokens are random, and only their sha256 hashes are persisted (see
 * hashApiKey for why a fast hash is right for CSPRNG secrets). Lookup by hash IS
 * the tenant derivation, so this runs on the SERVICE client like ApiKeyStore;
 * family-wide writes still filter by tenant. Every negative path returns null.
 *
 * Each grant maps to the API key approved at consent (`api_key_id`) and carries
 * explicit scopes, a subset of that key's scopes. An access token resolves only
 * while the key is active and unexpired, and its effective scopes are the grant's
 * scopes intersected with the key's CURRENT scopes, so narrowing or revoking the
 * key narrows or ends every grant made with it.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { and, eq, isNull, sql } from "@hypercrawl/db/orm";
import { getDb, apiKeys, oauthTokens, tenants, type ApiKeyScope, type Db } from "@hypercrawl/db";
import { hashApiKey, normalizeScopes } from "./api-keys.js";

export const OAUTH_TTL = { codeMs: 5 * 60_000, accessMs: 3600_000, refreshMs: 30 * 86400_000 };

export interface OAuthGrant {
  tenantId: string; userId: string; clientId: string; resource: string;
  /** The API key the user approved with. */
  apiKeyId: string;
  /** Scopes granted; must be a subset of the key's scopes (the consent step enforces it). */
  scopes: readonly ApiKeyScope[];
}
export interface ResolvedAccess { tenantId: string; userId: string; clientId: string; scopes: ApiKeyScope[]; apiKeyId: string | null }
export interface TokenPair { accessToken: string; refreshToken: string; expiresIn: number; scopes: ApiKeyScope[] }
export interface CodeRedemption { clientId: string; redirectUri: string; codeVerifier: string }

const mint = (prefix: string) => `${prefix}${randomBytes(32).toString("hex")}`;

function pkceMatches(verifier: string, challenge: string | null): boolean {
  if (!challenge || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const a = Buffer.from(createHash("sha256").update(verifier).digest("base64url"));
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class OAuthTokenStore {
  constructor(private _db?: Db) {}

  private get db(): Db {
    if (!this._db) this._db = getDb();
    return this._db;
  }

  /** Issue a single-use authorization code for an approved consent. */
  async createCode(grant: OAuthGrant & { codeChallenge: string; redirectUri: string }, now = new Date()): Promise<string> {
    const code = mint("hca_");
    const scopes = normalizeScopes(grant.scopes);
    if (!grant.apiKeyId) throw new Error("an OAuth grant must name the API key it was approved with");
    await this.db.insert(oauthTokens).values({
      ...grant, scopes, familyId: randomUUID(), kind: "code", tokenHash: hashApiKey(code),
      expiresAt: new Date(now.getTime() + OAUTH_TTL.codeMs),
    });
    return code;
  }

  /** Redeem a code. A second redemption revokes every token the code produced. */
  async exchangeCode(code: string, input: CodeRedemption, now = new Date()): Promise<TokenPair | null> {
    const row = await this.find(code, "code");
    if (!row || row.revokedAt || row.clientId !== input.clientId || row.redirectUri !== input.redirectUri) return null;
    if (row.usedAt) { await this.revokeFamily(row.tenantId, row.familyId, now); return null; }
    if (row.expiresAt <= now || !pkceMatches(input.codeVerifier, row.codeChallenge)) return null;
    if (!await this.consume(row.id, now)) { await this.revokeFamily(row.tenantId, row.familyId, now); return null; }
    return this.issuePair(row, now);
  }

  /** Rotate a refresh token. Presenting a rotated one revokes the whole family. */
  async refresh(refreshToken: string, clientId: string, now = new Date()): Promise<TokenPair | null> {
    const row = await this.find(refreshToken, "refresh");
    if (!row || row.revokedAt || row.clientId !== clientId) return null;
    if (row.usedAt) { await this.revokeFamily(row.tenantId, row.familyId, now); return null; }
    if (row.expiresAt <= now) return null;
    if (!await this.consume(row.id, now)) { await this.revokeFamily(row.tenantId, row.familyId, now); return null; }
    return this.issuePair(row, now);
  }

  /** Resolve a live access token issued for exactly this resource. */
  async resolveAccess(token: string, resource: string, now = new Date()): Promise<ResolvedAccess | null> {
    const row = await this.find(token, "access");
    if (!row || row.revokedAt || row.expiresAt <= now || row.resource !== resource) return null;
    let scopes = normalizeScopes(row.scopes ?? []);
    if (row.apiKeyId) {
      const [key] = await this.db.select({ isActive: apiKeys.isActive, expiresAt: apiKeys.expiresAt, scopes: apiKeys.scopes, tenantId: apiKeys.tenantId })
        .from(apiKeys).where(eq(apiKeys.id, row.apiKeyId)).limit(1);
      if (!key || !key.isActive || key.tenantId !== row.tenantId || (key.expiresAt && key.expiresAt <= now)) return null;
      scopes = scopes.filter((s) => (key.scopes ?? []).includes(s));
    }
    return { tenantId: row.tenantId, userId: row.userId, clientId: row.clientId, scopes, apiKeyId: row.apiKeyId };
  }

  /** RFC 7009: revoking any token in a family revokes the family. Unknown tokens are ignored. */
  async revoke(token: string, now = new Date()): Promise<void> {
    const [row] = await this.db.select({ tenantId: oauthTokens.tenantId, familyId: oauthTokens.familyId })
      .from(oauthTokens).where(eq(oauthTokens.tokenHash, hashApiKey(token))).limit(1);
    if (row) await this.revokeFamily(row.tenantId, row.familyId, now);
  }

  private async find(token: string, kind: "code" | "access" | "refresh") {
    const [row] = await this.db.select({
      id: oauthTokens.id, tenantId: oauthTokens.tenantId, userId: oauthTokens.userId,
      clientId: oauthTokens.clientId, resource: oauthTokens.resource, familyId: oauthTokens.familyId,
      codeChallenge: oauthTokens.codeChallenge, redirectUri: oauthTokens.redirectUri,
      apiKeyId: oauthTokens.apiKeyId, scopes: oauthTokens.scopes,
      expiresAt: oauthTokens.expiresAt, usedAt: oauthTokens.usedAt, revokedAt: oauthTokens.revokedAt,
    }).from(oauthTokens).innerJoin(tenants, eq(oauthTokens.tenantId, tenants.id))
      .where(and(eq(oauthTokens.tokenHash, hashApiKey(token)), eq(oauthTokens.kind, kind), isNull(tenants.deletedAt)))
      .limit(1);
    return row;
  }

  /** Atomic single-use claim: only one concurrent caller sees a row back. */
  private async consume(id: string, now: Date): Promise<boolean> {
    const rows = await this.db.update(oauthTokens).set({ usedAt: now })
      .where(and(eq(oauthTokens.id, id), isNull(oauthTokens.usedAt), isNull(oauthTokens.revokedAt)))
      .returning({ id: oauthTokens.id });
    return rows.length === 1;
  }

  private async revokeFamily(tenantId: string, familyId: string, now: Date): Promise<void> {
    await this.db.update(oauthTokens).set({ revokedAt: sql`coalesce(${oauthTokens.revokedAt}, ${now})` })
      .where(and(eq(oauthTokens.tenantId, tenantId), eq(oauthTokens.familyId, familyId)));
  }

  private async issuePair(
    row: Omit<OAuthGrant, "apiKeyId"> & { apiKeyId: string | null; familyId: string }, now: Date,
  ): Promise<TokenPair> {
    const accessToken = mint("hco_"), refreshToken = mint("hcr_");
    const base = {
      tenantId: row.tenantId, userId: row.userId, clientId: row.clientId, resource: row.resource, familyId: row.familyId,
      apiKeyId: row.apiKeyId, scopes: normalizeScopes(row.scopes),
    };
    await this.db.insert(oauthTokens).values([
      { ...base, kind: "access", tokenHash: hashApiKey(accessToken), expiresAt: new Date(now.getTime() + OAUTH_TTL.accessMs) },
      { ...base, kind: "refresh", tokenHash: hashApiKey(refreshToken), expiresAt: new Date(now.getTime() + OAUTH_TTL.refreshMs) },
    ]);
    return { accessToken, refreshToken, expiresIn: OAUTH_TTL.accessMs / 1000, scopes: base.scopes };
  }
}
