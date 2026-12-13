/**
 * An account's pinned exit (it carries the proxy password) is stored encrypted,
 * bound to its tenant and row, and the backfill moves legacy plaintext once.
 * Postgres-backed, so it runs only where a container runtime exists.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Db } from "@hypercrawl/db";
import { AccountStore } from "./accounts.js";
import { OrgAccountStore } from "./org-accounts.js";
import { backfillProxyUrlEncryption, decryptProxyUrl } from "./account-proxy-secret.js";
import { startRegistryTestDb, stopRegistryTestDb, hasContainerRuntime, type RegistryTestEnv } from "./test-helpers.js";

const RUN = hasContainerRuntime();
const EXIT = "http://u-sess-1:s3cr3t-pw@proxy.test:12321";
let env: RegistryTestEnv;

type Raw = { id: string; proxy_url: string | null; proxy_url_encrypted: Buffer | null };
const raw = async (id: string): Promise<Raw> =>
  (await env.admin.query<Raw>("SELECT id, proxy_url, proxy_url_encrypted FROM hypercrawl.platform_accounts WHERE id = $1", [id])).rows[0]!;

describe.skipIf(!RUN)("encrypted account exits", () => {
  beforeAll(async () => {
    process.env.SESSION_ENC_KEY ??= Buffer.alloc(32, 7).toString("base64");
    env = await startRegistryTestDb(["A", "B"]);
  }, 180_000);
  afterAll(async () => stopRegistryTestDb(env));

  it("stores the exit as ciphertext, never as plaintext, for both stores", async () => {
    const org = await new OrgAccountStore(env.db).enroll({ tenantId: "A", platform: "instagram", label: "hs:org-a:dm-1", externalOrgId: "org-a", proxyUrl: EXIT });
    await new AccountStore(env.db).put({ tenantId: "A", platform: "linkedin", label: "pool-1", storageState: { cookies: [], origins: [] }, proxyUrl: EXIT });
    const pooled = (await new AccountStore(env.db).listAllMeta("A")).find((m) => m.label === "pool-1")!;
    for (const id of [org.id, pooled.id]) {
      const row = await raw(id);
      expect(row.proxy_url).toBeNull();
      expect(row.proxy_url_encrypted!.toString("latin1")).not.toContain("s3cr3t");
    }
    expect(org.proxyUrl).toBe(EXIT);
    expect(pooled.proxyUrl).toBe(EXIT);
    expect((await new OrgAccountStore(env.db).get("A", org.id))?.proxyUrl).toBe(EXIT);
  });

  it("does not decrypt under another tenant or another row", async () => {
    const a = await new OrgAccountStore(env.db).enroll({ tenantId: "A", platform: "instagram", label: "hs:org-a:dm-2", externalOrgId: "org-a", proxyUrl: EXIT });
    const b = await new OrgAccountStore(env.db).enroll({ tenantId: "B", platform: "instagram", label: "hs:org-b:dm-1", externalOrgId: "org-b", proxyUrl: "http://other:pw@proxy.test:1" });
    const blob = (await raw(a.id)).proxy_url_encrypted!;
    expect(decryptProxyUrl("A", a.id, blob)).toBe(EXIT);
    expect(() => decryptProxyUrl("B", a.id, blob)).toThrow(/does not decrypt/);
    expect(() => decryptProxyUrl("A", b.id, blob)).toThrow(/does not decrypt/);
    // A's blob pasted onto B's row is refused, not served as B's exit.
    await env.admin.query("UPDATE hypercrawl.platform_accounts SET proxy_url_encrypted = $1 WHERE id = $2", [blob, b.id]);
    await expect(new OrgAccountStore(env.db).get("B", b.id)).rejects.toThrow(/does not decrypt/);
    expect(String(await new OrgAccountStore(env.db).get("B", b.id).catch((e: Error) => e.message))).not.toContain("s3cr3t");
  });

  it("backfills legacy plaintext once; a second run changes nothing", async () => {
    const legacy = async (tenant: string, label: string, url: string) => (await env.admin.query<{ id: string }>(
      `INSERT INTO hypercrawl.platform_accounts (tenant_id, platform, label, storage_state_encrypted, proxy_url)
       VALUES ($1, 'instagram', $2, '\\x00', $3) RETURNING id`, [tenant, label, url])).rows[0]!.id;
    const ids = [await legacy("A", "legacy-a", EXIT), await legacy("B", "legacy-b", "http://b:pw-b@proxy.test:2")];
    expect(await backfillProxyUrlEncryption(env.db)).toBe(2);
    const first = await Promise.all(ids.map(raw));
    expect(first.map((r) => r.proxy_url)).toEqual([null, null]);
    expect(decryptProxyUrl("A", ids[0]!, first[0]!.proxy_url_encrypted!)).toBe(EXIT);
    expect(decryptProxyUrl("B", ids[1]!, first[1]!.proxy_url_encrypted!)).toBe("http://b:pw-b@proxy.test:2");

    expect(await backfillProxyUrlEncryption(env.db)).toBe(0);
    const second = await Promise.all(ids.map(raw));
    expect(second.map((r) => r.proxy_url_encrypted!.equals(first[ids.indexOf(r.id)]!.proxy_url_encrypted!))).toEqual([true, true]);
  });

  it("moves a leftover plaintext exit before a store first reads it", async () => {
    const { rows } = await env.admin.query<{ id: string }>(
      `INSERT INTO hypercrawl.platform_accounts (tenant_id, platform, label, storage_state_encrypted, proxy_url)
       VALUES ('A', 'linkedin', 'legacy-pool', '\\x00', $1) RETURNING id`, [EXIT]);
    // A fresh client stands in for a process that has not read any exit yet.
    const fresh = drizzle(env.pool) as unknown as Db;
    const meta = (await new AccountStore(fresh).listMeta("A", "linkedin")).find((m) => m.id === rows[0]!.id);
    expect(meta?.proxyUrl).toBe(EXIT);
    expect((await raw(rows[0]!.id)).proxy_url).toBeNull();
  });

  it("keeps the legacy plaintext column from the app role and lets it read its own ciphertext", async () => {
    const can = async (col: string) => (await env.admin.query<{ ok: boolean }>(
      "SELECT has_column_privilege('hypercrawl_app', 'hypercrawl.platform_accounts', $1, 'SELECT') AS ok", [col])).rows[0]!.ok;
    // Ciphertext is AAD-bound to tenant + row and readable within the tenant (RLS);
    // the legacy plaintext exit stays service-only.
    expect(await can("proxy_url")).toBe(false);
    expect(await can("proxy_url_encrypted")).toBe(true);
    expect(await can("storage_state_encrypted")).toBe(true);
    expect(await can("label")).toBe(true);
  });
});
