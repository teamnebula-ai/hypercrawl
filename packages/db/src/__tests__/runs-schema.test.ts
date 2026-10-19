import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime, startRegistryTestDb, stopRegistryTestDb, type RegistryTestEnv } from "../../../registry/src/test-helpers.js";

let env: RegistryTestEnv | undefined;
const RUN = hasContainerRuntime();
if (RUN) beforeAll(async () => {
  env = await startRegistryTestDb(["A", "B"]);
  await env.admin.query("INSERT INTO hypercrawl.runs(tenant_id, kind) VALUES ('A', 'crawl'), ('B', 'acquire')");
  await env.admin.query("INSERT INTO hypercrawl.registry_entries(tenant_id, domain, url_pattern, data) VALUES ('A', 'a.test', '/*', '{}'), ('B', 'b.test', '/*', '{}')");
}, 180_000);
if (RUN) afterAll(async () => stopRegistryTestDb(env));

async function asTenant(tenantId: string, query: string) {
  const client = env!.admin;
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL ROLE hypercrawl_app");
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
    return (await client.query(query)).rows;
  } finally {
    await client.query("ROLLBACK");
  }
}

describe.skipIf(!RUN)("run schema tenant boundary", () => {
  it("isolates queued runs for each tenant and returns none without context", async () => {
    expect(await asTenant("A", "SELECT tenant_id FROM hypercrawl.runs")).toEqual([{ tenant_id: "A" }]);
    expect(await asTenant("B", "SELECT tenant_id FROM hypercrawl.runs")).toEqual([{ tenant_id: "B" }]);
    expect(await asTenant("", "SELECT tenant_id FROM hypercrawl.runs")).toEqual([]);
    await expect(asTenant("A", "INSERT INTO hypercrawl.runs(tenant_id, kind) VALUES ('B', 'crawl')")).rejects.toThrow(/row-level security/);
  });

  it("keeps existing policies independent of a public helper with conflicting output", async () => {
    await env!.admin.query("CREATE OR REPLACE FUNCTION public.current_tenant_id() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'B'::text $$");
    expect(await asTenant("A", "SELECT tenant_id FROM hypercrawl.registry_entries")).toEqual([{ tenant_id: "A" }]);
    expect(await asTenant("A", "SELECT tenant_id FROM hypercrawl.runs")).toEqual([{ tenant_id: "A" }]);
  });

  it("forces RLS for an ordinary table owner", async () => {
    await env!.admin.query("CREATE ROLE run_schema_owner NOLOGIN");
    await env!.admin.query("GRANT USAGE ON SCHEMA hypercrawl TO run_schema_owner");
    await env!.admin.query("ALTER TABLE hypercrawl.runs OWNER TO run_schema_owner");
    await env!.admin.query("BEGIN");
    try {
      await env!.admin.query("SET LOCAL ROLE run_schema_owner");
      expect((await env!.admin.query("SELECT id FROM hypercrawl.runs")).rows).toEqual([]);
    } finally {
      await env!.admin.query("ROLLBACK");
    }
  });

  it("provides the same-tenant parent key for later dataset references", async () => {
    const constraints = await env!.admin.query("SELECT conname FROM pg_constraint WHERE conrelid = 'hypercrawl.runs'::regclass AND contype = 'u'");
    expect(constraints.rows).toEqual([{ conname: "uq_runs_tenant_id" }]);
  });
});
