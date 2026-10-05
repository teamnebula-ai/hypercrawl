import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime, startRegistryTestDb, stopRegistryTestDb, type RegistryTestEnv } from "../../../registry/src/test-helpers.js";

let env: RegistryTestEnv | undefined;
let datasetA: string, datasetB: string;
const RUN = hasContainerRuntime();
if (RUN) beforeAll(async () => {
  env = await startRegistryTestDb(["A", "B"]);
  const runs = (await env.admin.query("INSERT INTO hypercrawl.runs(tenant_id, kind) VALUES ('A', 'crawl'), ('B', 'crawl') RETURNING id, tenant_id")).rows;
  const datasets = (await env.admin.query("INSERT INTO hypercrawl.datasets(tenant_id, name, run_id) VALUES ('A', 'a', $1), ('B', 'b', $2) RETURNING id", [runs[0].id, runs[1].id])).rows;
  [datasetA, datasetB] = datasets.map((row) => row.id);
  await env.admin.query("INSERT INTO hypercrawl.dataset_items(tenant_id, dataset_id, seq, data) VALUES ('A', $1, 2, '{\"value\":2}'), ('A', $1, 1, '{\"value\":1}'), ('B', $2, 1, '{}')", [datasetA, datasetB]);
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

describe.skipIf(!RUN)("dataset item schema tenant relationships", () => {
  it("orders own results and hides other tenants and empty context", async () => {
    expect(await asTenant("A", "SELECT seq, data FROM hypercrawl.dataset_items ORDER BY seq")).toEqual([{ seq: 1, data: { value: 1 } }, { seq: 2, data: { value: 2 } }]);
    expect(await asTenant("B", "SELECT seq FROM hypercrawl.dataset_items")).toEqual([{ seq: 1 }]);
    expect(await asTenant("", "SELECT seq FROM hypercrawl.dataset_items")).toEqual([]);
  });
  it("rejects a cross-tenant parent even at an unused sequence", async () => {
    await expect(asTenant("A", "INSERT INTO hypercrawl.dataset_items(tenant_id, dataset_id, seq, data) VALUES ('A', $1, 9, '{}')", [datasetB])).rejects.toMatchObject({ code: "23503", constraint: "dataset_items_tenant_dataset_fk" });
  });
  it("preserves per-dataset ordering uniqueness", async () => {
    await expect(asTenant("A", "INSERT INTO hypercrawl.dataset_items(tenant_id, dataset_id, seq, data) VALUES ('A', $1, 1, '{}')", [datasetA])).rejects.toMatchObject({ code: "23505", constraint: "uq_dataset_items_dataset_seq" });
  });
  it("cascades dataset deletion to items", async () => {
    expect(await asTenant("A", "WITH removed AS (DELETE FROM hypercrawl.datasets WHERE id=$1 RETURNING id) SELECT count(*)::int AS count FROM removed", [datasetA])).toEqual([{ count: 1 }]);
    const c = env!.admin;
    await c.query("BEGIN");
    try {
      await c.query("DELETE FROM hypercrawl.datasets WHERE id=$1", [datasetA]);
      expect((await c.query("SELECT seq FROM hypercrawl.dataset_items WHERE dataset_id=$1", [datasetA])).rows).toEqual([]);
    } finally { await c.query("ROLLBACK"); }
  });
  it("constrains an ordinary item owner with forced RLS", async () => {
    const c = env!.admin;
    await c.query("CREATE ROLE dataset_items_owner NOLOGIN");
    await c.query("GRANT USAGE ON SCHEMA hypercrawl TO dataset_items_owner");
    await c.query("ALTER TABLE hypercrawl.dataset_items OWNER TO dataset_items_owner");
    await c.query("BEGIN");
    try {
      await c.query("SET LOCAL ROLE dataset_items_owner");
      expect((await c.query("SELECT id FROM hypercrawl.dataset_items")).rows).toEqual([]);
    } finally { await c.query("ROLLBACK"); }
  });
});
