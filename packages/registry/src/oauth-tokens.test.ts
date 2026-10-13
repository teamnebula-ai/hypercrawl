import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OAuthTokenStore, OAUTH_TTL } from "./oauth-tokens.js";
import { hasContainerRuntime, startRegistryTestDb, stopRegistryTestDb, type RegistryTestEnv } from "./test-helpers.js";

const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let store: OAuthTokenStore;
const resource = "https://hc.test/mcp";
const verifier = "v".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");
const grant = (tenantId: string) => ({ tenantId, userId: `user-${tenantId}`, clientId: "client-1", resource });
const redeem = { clientId: "client-1", redirectUri: "https://claude.ai/api/mcp/auth_callback", codeVerifier: verifier };
const issue = async (tenantId = "A", now = new Date()) =>
  store.exchangeCode(await store.createCode({ ...grant(tenantId), codeChallenge: challenge, redirectUri: redeem.redirectUri }, now), redeem, now);

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["A", "B"]);
    store = new OAuthTokenStore(env.db);
  }, 180_000);
  afterAll(async () => stopRegistryTestDb(env));
}

describe.skipIf(!RUN)("OAuthTokenStore", () => {
  it("exchanges a code once for tokens bound to the grant", async () => {
    const pair = await issue("A");
    expect(pair?.accessToken).toMatch(/^hco_[a-f0-9]{64}$/);
    expect(await store.resolveAccess(pair!.accessToken, resource)).toEqual({ tenantId: "A", userId: "user-A", clientId: "client-1" });
    const rows = await env.admin.query("SELECT 1 FROM oauth_tokens WHERE token_hash = $1", [pair!.accessToken]);
    expect(rows.rows).toHaveLength(0);
  });

  it("rejects a PKCE mismatch, wrong client and wrong redirect", async () => {
    const code = await store.createCode({ ...grant("A"), codeChallenge: challenge, redirectUri: redeem.redirectUri });
    expect(await store.exchangeCode(code, { ...redeem, codeVerifier: "w".repeat(43) })).toBeNull();
    expect(await store.exchangeCode(code, { ...redeem, clientId: "client-2" })).toBeNull();
    expect(await store.exchangeCode(code, { ...redeem, redirectUri: "http://localhost:1/cb" })).toBeNull();
    expect(await store.exchangeCode(code, redeem)).not.toBeNull();
  });

  it("rejects code reuse and revokes the tokens it issued", async () => {
    const code = await store.createCode({ ...grant("A"), codeChallenge: challenge, redirectUri: redeem.redirectUri });
    const pair = await store.exchangeCode(code, redeem);
    expect(await store.exchangeCode(code, redeem)).toBeNull();
    expect(await store.resolveAccess(pair!.accessToken, resource)).toBeNull();
    expect(await store.refresh(pair!.refreshToken, "client-1")).toBeNull();
  });

  it("rejects an expired code", async () => {
    const past = new Date(Date.now() - OAUTH_TTL.codeMs - 1000);
    const code = await store.createCode({ ...grant("A"), codeChallenge: challenge, redirectUri: redeem.redirectUri }, past);
    expect(await store.exchangeCode(code, redeem)).toBeNull();
  });

  it("rotates refresh tokens and revokes the family when an old one is reused", async () => {
    const first = await issue("A");
    const second = await store.refresh(first!.refreshToken, "client-1");
    expect(second?.refreshToken).not.toBe(first!.refreshToken);
    expect(await store.resolveAccess(second!.accessToken, resource)).not.toBeNull();
    expect(await store.refresh(first!.refreshToken, "client-1")).toBeNull();
    expect(await store.resolveAccess(second!.accessToken, resource)).toBeNull();
    expect(await store.refresh(second!.refreshToken, "client-1")).toBeNull();
  });

  it("refuses a refresh token presented by another client", async () => {
    const pair = await issue("A");
    expect(await store.refresh(pair!.refreshToken, "client-2")).toBeNull();
  });

  it("returns null for an expired, wrong-resource, revoked or unknown access token", async () => {
    const old = await issue("A", new Date(Date.now() - OAUTH_TTL.accessMs - 1000));
    expect(await store.resolveAccess(old!.accessToken, resource)).toBeNull();
    const pair = await issue("A");
    expect(await store.resolveAccess(pair!.accessToken, "https://other.test/mcp")).toBeNull();
    await store.revoke(pair!.refreshToken);
    expect(await store.resolveAccess(pair!.accessToken, resource)).toBeNull();
    expect(await store.resolveAccess(`hco_${"0".repeat(64)}`, resource)).toBeNull();
  });

  it("keeps each tenant's token on its own tenant", async () => {
    const b = await issue("B");
    expect((await store.resolveAccess(b!.accessToken, resource))?.tenantId).toBe("B");
    await env.admin.query("UPDATE tenants SET deleted_at = now() WHERE id = 'B'");
    try {
      expect(await store.resolveAccess(b!.accessToken, resource)).toBeNull();
    } finally {
      await env.admin.query("UPDATE tenants SET deleted_at = NULL WHERE id = 'B'");
    }
  });
});
