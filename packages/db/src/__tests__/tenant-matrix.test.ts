/**
 * Cross-tenant matrix over EVERY table with row-level security, through the real
 * restricted runtime login (NOSUPERUSER, NOBYPASSRLS, NOINHERIT) that assumes
 * hypercrawl_app with SET LOCAL ROLE, exactly like withTenantContext.
 *
 * For each table: tenant A cannot SELECT, INSERT, UPDATE or DELETE tenant B's
 * rows, cannot move its own row to B, and a missing or empty tenant context sees
 * zero rows and cannot write. The table list is discovered from pg_class, so a
 * new RLS table without a fixture here fails the suite.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { hasContainerRuntime } from "../../../registry/src/test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "../../../registry/src/runtime-test-helpers.js";

const RUN = hasContainerRuntime();
let env: RuntimeTestEnv | undefined;
let app: Client | undefined;

/**
 * Fixture per RLS table. `insert` takes $1 = tenant, $2 = unique suffix; parents
 * are found by subquery in the same tenant. `owner` is the tenant column.
 */
interface Fixture { owner: string; insert: string; noMove?: boolean }
const P = (table: string) => `(SELECT id FROM hypercrawl.${table} WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 1)`;
const FIXTURES: Record<string, Fixture> = {
  tenants: { owner: "id", noMove: true, insert: "INSERT INTO hypercrawl.tenants(id, name, slug) VALUES ($1 || $2, 'x', 'slug-' || $1 || $2)" },
  users: { owner: "active_tenant_id", noMove: true, insert: "INSERT INTO hypercrawl.users(id, email, active_tenant_id) VALUES ('u-' || $1 || $2, $1 || $2 || '@x.test', $1)" },
  api_keys: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.api_keys(key_hash, tenant_id, user_id, name) VALUES ('h' || $1 || $2, $1, 'user-' || $1, 'k')" },
  registry_entries: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.registry_entries(tenant_id, domain, url_pattern, data) VALUES ($1, $1 || $2 || '.test', '/*', '{}')" },
  request_log: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.request_log(tenant_id, domain, status) VALUES ($1, $2, 'ok')" },
  sessions: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.sessions(tenant_id, domain, storage_state_encrypted) VALUES ($1, $1 || $2 || '.test', '\\x00')" },
  capability_memory: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.capability_memory(tenant_id, domain, page_type, tier) VALUES ($1, $1 || $2 || '.test', 'p', 1)" },
  crawl_snapshots: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.crawl_snapshots(tenant_id, stream_key, intent, seed_url, hashes) VALUES ($1, $2, 'markdown', 'https://x.test', '{}')" },
  platform_accounts: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.platform_accounts(tenant_id, platform, label, storage_state_encrypted) VALUES ($1, 'instagram', $2, '\\x00')" },
  instagram_action_receipts: { owner: "tenant_id", insert: `INSERT INTO hypercrawl.instagram_action_receipts(tenant_id, account_id, idempotency_key, request_hash, action, target) VALUES ($1, ${P("platform_accounts")}, $2, 'h', 'like', 't')` },
  script_action_receipts: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.script_action_receipts(tenant_id, idempotency_key, script_id, script_version) VALUES ($1, $2, 's', 1)" },
  authored_scripts: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.authored_scripts(tenant_id, script_id, version, host, script) VALUES ($1, 's-' || $2, 1, 'board.test', '{}')" },
  account_leases: { owner: "tenant_id", insert: `INSERT INTO hypercrawl.account_leases(account_id, tenant_id, purpose) VALUES (${P("platform_accounts")}, $1, 'lease-' || $2)` },
  runs: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.runs(tenant_id, kind) VALUES ($1, 'crawl' || $2)" },
  datasets: { owner: "tenant_id", insert: `INSERT INTO hypercrawl.datasets(tenant_id, name, run_id) VALUES ($1, $2, ${P("runs")})` },
  dataset_items: { owner: "tenant_id", insert: `INSERT INTO hypercrawl.dataset_items(tenant_id, dataset_id, seq, data) VALUES ($1, ${P("datasets")}, length($2) + floor(random() * 1000000)::int, '{}')` },
  schedules: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.schedules(tenant_id, cron, run_kind, next_run_at) VALUES ($1, '0 * * * *', 'crawl' || $2, now())" },
  webhooks: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.webhooks(tenant_id, event, url, secret) VALUES ($1, 'run.failed', 'https://' || $2 || '.test', 's')" },
  webhook_deliveries: { owner: "tenant_id", insert: `INSERT INTO hypercrawl.webhook_deliveries(tenant_id, webhook_id) VALUES ($1, ${P("webhooks")})` },
  oauth_tokens: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.oauth_tokens(tenant_id, user_id, client_id, resource, family_id, kind, token_hash, expires_at) VALUES ($1, 'user-' || $1, 'c', 'r', gen_random_uuid(), 'access', 'th' || $1 || $2, now() + interval '1 hour')" },
  // One row per tenant: the own-row write upserts, and the WITH CHECK still refuses another tenant.
  tenant_quotas: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.tenant_quotas(tenant_id, requests_per_minute) VALUES ($1, 60) ON CONFLICT (tenant_id) DO UPDATE SET requests_per_minute = excluded.requests_per_minute" },
  tenant_rate_buckets: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.tenant_rate_buckets(tenant_id, tokens) VALUES ($1, 1) ON CONFLICT (tenant_id) DO UPDATE SET tokens = excluded.tokens" },
  tenant_browser_contexts: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.tenant_browser_contexts(id, tenant_id, replica, kind, expires_at) VALUES (gen_random_uuid(), $1, 'replica-' || $2, 'render', now() + interval '1 minute')" },
  tenant_spend_daily: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.tenant_spend_daily(tenant_id, day, usd) VALUES ($1, current_date, 0.01) ON CONFLICT (tenant_id, day) DO UPDATE SET usd = excluded.usd" },
  route_requests: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.route_requests(tenant_id, host, path_template, intent, auth_state, hour, candidate_id, outcome, latency_ms) VALUES ($1, $2 || '.test', '/', 'read', 'anonymous', 0, 'fetch', 'success', 1)" },
  mcp_session_owners: { owner: "tenant_id", insert: "INSERT INTO hypercrawl.mcp_session_owners(session_id, tenant_id, owner_url, expires_at) VALUES ($1 || $2 || gen_random_uuid(), $1, 'http://replica.test', now() + interval '1 hour')" },
};
const ORDER = Object.keys(FIXTURES);
/** Bind values for a fixture insert (some fixtures need no suffix). */
const args = (insert: string, tenant: string, suffix: string) => (insert.includes("$2") ? [tenant, suffix] : [tenant]);

/** Run `query` as hypercrawl_app; `tenant` undefined = no GUC at all. Always rolls back. */
async function asApp<T = Record<string, unknown>>(tenant: string | undefined, query: string, values: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
  const c = app!;
  await c.query("BEGIN");
  try {
    await c.query("SET LOCAL ROLE hypercrawl_app");
    if (tenant !== undefined) await c.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant]);
    const r = await c.query(query, values);
    return { rows: r.rows as T[], rowCount: r.rowCount ?? 0 };
  } finally { await c.query("ROLLBACK"); }
}

async function rejects(tenant: string | undefined, query: string, values: unknown[] = []): Promise<string> {
  try { await asApp(tenant, query, values); } catch (err) { return (err as { code?: string }).code ?? "error"; }
  return "accepted";
}

if (RUN) {
  beforeAll(async () => {
    env = await startRuntimeTestDb(["A", "B"]);
    // Fixtures go in as the migration owner (bypasses RLS); the runtime login is the subject.
    await env.admin.query("UPDATE hypercrawl.users SET active_tenant_id = substring(id from 6) WHERE id IN ('user-A', 'user-B')");
    for (const table of ORDER) {
      if (table === "tenants" || table === "users") continue;
      for (const t of ["A", "B"]) await env.admin.query(FIXTURES[table]!.insert, args(FIXTURES[table]!.insert, t, "seed"));
    }
    app = new Client({ connectionString: env.runtimeUri });
    await app.connect();
  }, 240_000);
  afterAll(async () => {
    await app?.end().catch(() => {});
    await stopRuntimeTestDb(env);
  });
}

describe.skipIf(!RUN)("cross-tenant RLS matrix (restricted runtime login, app role)", () => {
  it("covers every RLS table in the hypercrawl schema, and every tenant table forces RLS", async () => {
    const { rows } = await env!.admin.query<{ relname: string; force: boolean }>(
      `SELECT c.relname, c.relforcerowsecurity AS force FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'hypercrawl' AND c.relkind = 'r' AND c.relrowsecurity ORDER BY 1`);
    expect(rows.map((r) => r.relname).sort()).toEqual([...ORDER].sort());
    const unforced = rows.filter((r) => !r.force).map((r) => r.relname).sort();
    expect(unforced).toEqual(["tenants", "users"]);
  });

  it("the runtime login cannot bypass RLS on its own", async () => {
    const { rows } = await env!.admin.query(
      "SELECT rolsuper, rolbypassrls, rolinherit FROM pg_roles WHERE rolname = 'runtime_test_login'");
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, rolinherit: false });
  });

  describe.each(ORDER)("%s", (table) => {
    const f = FIXTURES[table]!;
    const col = f.owner;

    it("SELECT: A sees only A; B's rows are invisible", async () => {
      const own = await asApp<{ owner: string }>("A", `SELECT ${col} AS owner FROM hypercrawl.${table}`);
      expect(own.rows.length).toBeGreaterThan(0);
      expect(own.rows.every((r) => r.owner === "A")).toBe(true);
      expect((await asApp("A", `SELECT 1 FROM hypercrawl.${table} WHERE ${col} = 'B'`)).rowCount).toBe(0);
    });

    it("missing or empty tenant context sees zero rows", async () => {
      expect((await asApp(undefined, `SELECT 1 FROM hypercrawl.${table}`)).rowCount).toBe(0);
      expect((await asApp("", `SELECT 1 FROM hypercrawl.${table}`)).rowCount).toBe(0);
    });

    it("INSERT: A cannot write a row for B, and no context cannot write at all", async () => {
      expect(await rejects("A", f.insert, args(f.insert, "B", "x-a"))).toBe("42501");
      expect(await rejects(undefined, f.insert, args(f.insert, "A", "x-none"))).toBe("42501");
      expect(await rejects("", f.insert, args(f.insert, "A", "x-empty"))).toBe("42501");
    });

    it("UPDATE and DELETE: B's rows match nothing for A", async () => {
      expect((await asApp("A", `UPDATE hypercrawl.${table} SET ${col} = ${col} WHERE ${col} = 'B'`)).rowCount).toBe(0);
      expect((await asApp("A", `DELETE FROM hypercrawl.${table} WHERE ${col} = 'B'`)).rowCount).toBe(0);
      expect((await asApp(undefined, `DELETE FROM hypercrawl.${table}`)).rowCount).toBe(0);
    });

    it.skipIf(f.noMove)("UPDATE cannot move A's row into tenant B", async () => {
      expect(await rejects("A", `UPDATE hypercrawl.${table} SET ${col} = 'B' WHERE ${col} = 'A'`)).toBe("42501");
    });
  });

  it("tenant A can still write its own rows in every tenant table", async () => {
    // One transaction, in dependency order, so children find the parents just written.
    const c = app!;
    await c.query("BEGIN");
    try {
      await c.query("SET LOCAL ROLE hypercrawl_app");
      await c.query("SELECT set_config('app.current_tenant_id', 'A', true)");
      for (const table of ORDER) {
        if (table === "tenants" || table === "users") continue;
        const insert = FIXTURES[table]!.insert;
        expect((await c.query(insert, args(insert, "A", "own"))).rowCount).toBe(1);
      }
    } finally { await c.query("ROLLBACK"); }
  });

  it("users: a tenant reads only its own users, including key holders, and cannot write users", async () => {
    await env!.admin.query("INSERT INTO hypercrawl.users(id, email) VALUES ('user-keyholder', 'kh@x.test')");
    await env!.admin.query("INSERT INTO hypercrawl.api_keys(key_hash, tenant_id, user_id, name) VALUES ('kh-hash', 'A', 'user-keyholder', 'k')");
    const a = await asApp<{ id: string }>("A", "SELECT id FROM hypercrawl.users ORDER BY id");
    expect(a.rows.map((r) => r.id)).toEqual(["user-A", "user-keyholder"]);
    const b = await asApp<{ id: string }>("B", "SELECT id FROM hypercrawl.users ORDER BY id");
    expect(b.rows.map((r) => r.id)).toEqual(["user-B"]);
    expect((await asApp("A", "UPDATE hypercrawl.users SET name = 'x'")).rowCount).toBe(0);
  });

  it("credential hashes and signing secrets stay unreadable to the app role", async () => {
    for (const [table, column] of [["api_keys", "key_hash"], ["oauth_tokens", "token_hash"], ["webhooks", "secret"], ["platform_accounts", "proxy_url"]]) {
      expect(await rejects("A", `SELECT ${column} FROM hypercrawl.${table}`)).toBe("42501");
    }
  });
});
