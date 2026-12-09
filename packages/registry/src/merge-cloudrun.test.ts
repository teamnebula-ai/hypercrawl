/**
 * ENG-2096: copying Cloud Run's identity rows into the VM database.
 *
 * The first block runs everywhere (pure crypto). The second needs two real
 * Postgres databases from testcontainers, so it runs where Docker exists (CI).
 */
import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { Client } from "pg";
import { encrypt, decrypt } from "./crypto.js";
import { applyMerge, planMerge, reencryptAccount } from "./merge-cloudrun.js";
import { hashApiKey } from "./api-keys.js";
import { startRegistryTestDb, stopRegistryTestDb, hasContainerRuntime, type RegistryTestEnv } from "./test-helpers.js";

const OLD = Buffer.alloc(32, 1);
const NEW = Buffer.alloc(32, 2);
const keys = { source: OLD, target: NEW };
const hex = (b: Buffer) => `\\x${b.toString("hex")}`;
const unhex = (s: unknown) => Buffer.from(String(s).slice(2), "hex");
const STATE = Buffer.from(JSON.stringify({ cookies: [{ name: "sessionid", value: "v" }], origins: [] }));
const EXIT = "http://user:pw@proxy.test:1";
const proxyAad = (tenant: string, id: string) => Buffer.from(`platform_accounts.proxy_url:${tenant}:${id}`);

describe("reencryptAccount", () => {
  it("re-encrypts an org account (id-bound state) and its exit under the new key, same AAD", () => {
    const id = randomUUID();
    const row = {
      id, tenant_id: "hyperscale", external_org_id: "org_1",
      storage_state_encrypted: hex(encrypt(STATE, OLD, Buffer.from(id))),
      proxy_url_encrypted: hex(encrypt(Buffer.from(EXIT), OLD, proxyAad("hyperscale", id))),
    };
    const r = reencryptAccount(row, keys);
    if ("error" in r) throw new Error(r.error);
    expect(r.count).toBe(2);
    expect(decrypt(unhex(r.row.storage_state_encrypted), NEW, Buffer.from(id))).toEqual(STATE);
    expect(decrypt(unhex(r.row.proxy_url_encrypted), NEW, proxyAad("hyperscale", id)).toString()).toBe(EXIT);
    expect(() => decrypt(unhex(r.row.storage_state_encrypted), OLD, Buffer.from(id))).toThrow();
  });

  it("keeps a pooled account's state unbound", () => {
    const id = randomUUID();
    const r = reencryptAccount({ id, tenant_id: "t", external_org_id: null, storage_state_encrypted: hex(encrypt(STATE, OLD)), proxy_url_encrypted: null }, keys);
    if ("error" in r) throw new Error(r.error);
    expect(r.count).toBe(1);
    expect(decrypt(unhex(r.row.storage_state_encrypted), NEW)).toEqual(STATE);
    expect(r.row.proxy_url_encrypted).toBeNull();
  });

  it("reports a blob the source key cannot open instead of copying it", () => {
    const id = randomUUID();
    const r = reencryptAccount({ id, tenant_id: "t", storage_state_encrypted: hex(encrypt(STATE, NEW)) }, keys);
    expect(r).toEqual({ error: `platform_accounts ${id}: storage_state does not decrypt with the source key` });
  });
});

const RUN = hasContainerRuntime();
let src: RegistryTestEnv, dst: RegistryTestEnv;

async function count(c: Client, table: string): Promise<number> {
  return Number((await c.query(`SELECT count(*)::int AS n FROM hypercrawl.${table}`)).rows[0].n);
}

async function seedSource(c: Client) {
  const accountId = randomUUID();
  await c.query("INSERT INTO hypercrawl.tenants (id, name, slug) VALUES ('nebos:w1', 'NEBOS workspace', 'nebos:w1')");
  await c.query("INSERT INTO hypercrawl.users (id, email, active_tenant_id) VALUES ('svc', 'svc@example.com', 'hyperscale')");
  await c.query(
    "INSERT INTO hypercrawl.api_keys (id, key_hash, tenant_id, user_id, name, permissions) VALUES ($1, $2, 'hyperscale', 'svc', 'prod', '[\"mcp\"]'::jsonb)",
    [randomUUID(), hashApiKey("hc_" + "a".repeat(48))],
  );
  await c.query(
    `INSERT INTO hypercrawl.platform_accounts (id, tenant_id, platform, label, external_org_id, storage_state_encrypted, proxy_url_encrypted, health)
     VALUES ($1, 'hyperscale', 'instagram', 'hs:org_1:dm', 'org_1', $2, $3, 'cooling')`,
    [accountId, encrypt(STATE, OLD, Buffer.from(accountId)), encrypt(Buffer.from(EXIT), OLD, proxyAad("hyperscale", accountId))],
  );
  await c.query(
    "INSERT INTO hypercrawl.instagram_action_receipts (tenant_id, account_id, idempotency_key, request_hash, action, target, status) VALUES ('hyperscale', $1, 'k1', 'h', 'follow', 'x', 'confirmed')",
    [accountId],
  );
  return accountId;
}

describe.skipIf(!RUN)("merge Cloud Run identity rows into the VM database", () => {
  beforeAll(async () => {
    // Both sides share "hyperscale", as the real databases do; the VM's row wins.
    src = await startRegistryTestDb(["hyperscale"]);
    dst = await startRegistryTestDb(["local", "hyperscale"]);
  }, 300_000);
  afterAll(async () => {
    await stopRegistryTestDb(src);
    await stopRegistryTestDb(dst);
  });
  beforeEach(async () => {
    for (const env of [src, dst]) {
      await env.admin.query("TRUNCATE hypercrawl.instagram_action_receipts, hypercrawl.platform_accounts, hypercrawl.api_keys CASCADE");
      await env.admin.query("DELETE FROM hypercrawl.users WHERE id NOT LIKE 'user-%'");
      await env.admin.query("DELETE FROM hypercrawl.tenants WHERE id NOT IN ('local', 'hyperscale')");
    }
  });

  it("dry run counts every table and writes nothing", async () => {
    await seedSource(src.admin);
    const plan = await planMerge(src.admin, dst.admin, keys);
    expect(plan.blocked).toBe(false);
    expect(Object.fromEntries(plan.tables.map((t) => [t.table, [t.source, t.present, t.insert]]))).toEqual({
      tenants: [2, 1, 1],
      users: [2, 1, 1],
      api_keys: [1, 0, 1],
      platform_accounts: [1, 0, 1],
      instagram_action_receipts: [1, 0, 1],
    });
    expect(plan.reencrypted).toBe(2);
    expect(await count(dst.admin, "api_keys")).toBe(0);
    expect(await count(dst.admin, "tenants")).toBe(2);
  });

  it("copies with ids preserved, re-encrypts under the target key, and is idempotent", async () => {
    const accountId = await seedSource(src.admin);
    const first = await applyMerge(src.admin, dst.admin, keys);
    expect(first.applied).toBe(true);
    const key = await dst.admin.query("SELECT tenant_id, permissions FROM hypercrawl.api_keys WHERE key_hash = $1", [hashApiKey("hc_" + "a".repeat(48))]);
    expect(key.rows).toEqual([{ tenant_id: "hyperscale", permissions: ["mcp"] }]);
    const acct = (await dst.admin.query("SELECT storage_state_encrypted s, proxy_url_encrypted p FROM hypercrawl.platform_accounts WHERE id = $1", [accountId])).rows[0];
    expect(decrypt(acct.s, NEW, Buffer.from(accountId))).toEqual(STATE);
    expect(decrypt(acct.p, NEW, proxyAad("hyperscale", accountId)).toString()).toBe(EXIT);
    // The VM's own tenant row is untouched.
    expect((await dst.admin.query("SELECT slug FROM hypercrawl.tenants WHERE id = 'hyperscale'")).rows[0].slug).toBe("tenant-hyperscale");

    const second = await applyMerge(src.admin, dst.admin, keys);
    expect(second.tables.every((t) => t.insert === 0 && t.conflicts.length === 0)).toBe(true);
    expect(await count(dst.admin, "instagram_action_receipts")).toBe(1);
  });

  it("refuses the whole copy when a row collides with a different id", async () => {
    await seedSource(src.admin);
    await dst.admin.query("INSERT INTO hypercrawl.users (id, email) VALUES ('someone-else', 'svc@example.com')");
    const plan = await applyMerge(src.admin, dst.admin, keys);
    expect(plan.applied).toBe(false);
    expect(plan.blocked).toBe(true);
    expect(plan.tables.find((t) => t.table === "users")!.conflicts[0]).toMatch(/email already belongs to someone-else/);
    // Dependents of the blocked user are reported too, and nothing at all was written.
    expect(await count(dst.admin, "api_keys")).toBe(0);
    expect(await count(dst.admin, "platform_accounts")).toBe(0);
    expect(await count(dst.admin, "tenants")).toBe(2);
  });
});
