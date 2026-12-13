import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime, startRegistryTestDb, stopRegistryTestDb, type RegistryTestEnv } from "../../../registry/src/test-helpers.js";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const up = read("../../drizzle/0023_tenancy_key_scopes.sql");
const down = read("../../drizzle/rollback/0023_tenancy_key_scopes.down.sql");
const RUN = hasContainerRuntime();
let env: RegistryTestEnv | undefined;

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["A"]);
    await env.admin.query("INSERT INTO hypercrawl.api_keys(key_hash, tenant_id, user_id, name) VALUES ('h1', 'A', 'user-A', 'k')");
  }, 180_000);
  afterAll(async () => stopRegistryTestDb(env));
}

async function shape() {
  const c = env!.admin;
  const cols = (await c.query(`SELECT table_name || '.' || column_name AS c FROM information_schema.columns
    WHERE table_schema = 'hypercrawl' AND ((table_name = 'api_keys' AND column_name = 'scopes')
      OR (table_name = 'oauth_tokens' AND column_name IN ('scopes', 'api_key_id'))) ORDER BY 1`)).rows.map((r) => r.c);
  const policy = (await c.query("SELECT qual FROM pg_policies WHERE schemaname = 'hypercrawl' AND policyname = 'hc_users_read'")).rows[0]?.qual;
  const forced = (await c.query("SELECT relforcerowsecurity AS f FROM pg_class WHERE oid = 'hypercrawl.sessions'::regclass")).rows[0]?.f;
  return { cols, permissiveUsers: policy === "true", forced };
}

describe.skipIf(!RUN)("migration 0023 is reversible", () => {
  it("rolls back cleanly, keeps existing keys, and re-applies", async () => {
    expect(await shape()).toEqual({ cols: ["api_keys.scopes", "oauth_tokens.api_key_id", "oauth_tokens.scopes"], permissiveUsers: false, forced: true });
    expect((await env!.admin.query("SELECT scopes FROM hypercrawl.api_keys WHERE key_hash = 'h1'")).rows[0].scopes).toEqual(["read", "run", "admin"]);
    await env!.admin.query(down);
    expect(await shape()).toEqual({ cols: [], permissiveUsers: true, forced: false });
    expect((await env!.admin.query("SELECT count(*)::int AS n FROM hypercrawl.api_keys")).rows[0].n).toBe(1);
    for (const stmt of up.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean)) await env!.admin.query(stmt);
    expect(await shape()).toEqual({ cols: ["api_keys.scopes", "oauth_tokens.api_key_id", "oauth_tokens.scopes"], permissiveUsers: false, forced: true });
    expect((await env!.admin.query("SELECT scopes FROM hypercrawl.api_keys WHERE key_hash = 'h1'")).rows[0].scopes).toEqual(["read", "run", "admin"]);
  });
});
