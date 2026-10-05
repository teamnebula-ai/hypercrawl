import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime, startRegistryTestDb, stopRegistryTestDb, type RegistryTestEnv } from "../../../registry/src/test-helpers.js";

let env: RegistryTestEnv | undefined;
let runA: string, spareA: string, spareB: string, datasetA: string, datasetB: string;
const RUN = hasContainerRuntime();
if (RUN) beforeAll(async () => {
  env = await startRegistryTestDb(["A", "B"]);
  const a = await env.admin.query("INSERT INTO hypercrawl.runs(tenant_id, kind) VALUES ('A', 'crawl'), ('A', 'crawl') RETURNING id");
  const b = await env.admin.query("INSERT INTO hypercrawl.runs(tenant_id, kind) VALUES ('B', 'crawl'), ('B', 'crawl') RETURNING id");
  [runA, spareA] = a.rows.map((row) => row.id);
  spareB = b.rows[1].id;
  datasetA = (await env.admin.query("INSERT INTO hypercrawl.datasets(tenant_id, name, run_id) VALUES ('A', 'result-a', $1) RETURNING id", [runA])).rows[0].id;
  datasetB = (await env.admin.query("INSERT INTO hypercrawl.datasets(tenant_id, name, run_id) VALUES ('B', 'result-b', $1) RETURNING id", [b.rows[0].id])).rows[0].id;
}, 180_000);
if (RUN) afterAll(async () => stopRegistryTestDb(env));

async function asTenant(tenant: string, query: string, values: unknown[] = []) {
  const c = env!.admin;
  await c.query("BEGIN");
  try {
    await c.query("SET LOCAL ROLE hypercrawl_app");
    await c.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant]);
    return (await c.query(query, values)).rows;
  } finally { await c.query("ROLLBACK"); }
}

describe.skipIf(!RUN)("dataset schema tenant relationships", () => {
  it("permits own-tenant data and hides other tenants and empty context", async () => {
    expect(await asTenant("A", "SELECT id FROM hypercrawl.datasets")).toEqual([{ id: datasetA }]);
    expect(await asTenant("B", "SELECT id FROM hypercrawl.datasets")).toEqual([{ id: datasetB }]);
    expect(await asTenant("", "SELECT id FROM hypercrawl.datasets")).toEqual([]);
    expect(await asTenant("A", "UPDATE hypercrawl.runs SET dataset_id = $1 WHERE id = $2 RETURNING id", [datasetA, runA])).toEqual([{ id: runA }]);
  });

  it("rejects a dataset linked to another tenant's unused run", async () => {
    await expect(asTenant("A", "INSERT INTO hypercrawl.datasets(tenant_id, name, run_id) VALUES ('A', 'wrong-parent', $1)", [spareB])).rejects.toMatchObject({ code: "23503", constraint: "datasets_tenant_run_fk" });
  });

  it("rejects a run pointing to another tenant's dataset", async () => {
    await expect(asTenant("A", "UPDATE hypercrawl.runs SET dataset_id = $1 WHERE id = $2", [datasetB, spareA])).rejects.toMatchObject({ code: "23503", constraint: "runs_tenant_dataset_fk" });
  });

  it("constrains an ordinary dataset owner with forced RLS", async () => {
    const c = env!.admin;
    await c.query("CREATE ROLE dataset_schema_owner NOLOGIN");
    await c.query("GRANT USAGE ON SCHEMA hypercrawl TO dataset_schema_owner");
    await c.query("ALTER TABLE hypercrawl.datasets OWNER TO dataset_schema_owner");
    await c.query("BEGIN");
    try {
      await c.query("SET LOCAL ROLE dataset_schema_owner");
      expect((await c.query("SELECT id FROM hypercrawl.datasets")).rows).toEqual([]);
    } finally { await c.query("ROLLBACK"); }
  });
});
