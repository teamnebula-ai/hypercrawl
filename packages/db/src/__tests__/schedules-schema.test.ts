import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime, startRegistryTestDb, stopRegistryTestDb, type RegistryTestEnv } from "../../../registry/src/test-helpers.js";

let env: RegistryTestEnv | undefined;
const RUN = hasContainerRuntime();
if (RUN) beforeAll(async () => {
  env = await startRegistryTestDb(["A", "B"]);
  await env.admin.query("INSERT INTO hypercrawl.schedules(tenant_id, cron, run_kind, next_run_at) VALUES ('A', '* * * * *', 'crawl', now()), ('B', '0 * * * *', 'acquire', now())");
}, 180_000);
if (RUN) afterAll(async () => stopRegistryTestDb(env));
async function asTenant(tenant: string, query: string) {
  const c = env!.admin;
  await c.query("BEGIN");
  try {
    await c.query("SET LOCAL ROLE hypercrawl_app");
    await c.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant]);
    return (await c.query(query)).rows;
  } finally { await c.query("ROLLBACK"); }
}
describe.skipIf(!RUN)("schedule schema tenant isolation", () => {
  it("applies defaults and permits only own-tenant access", async () => {
    expect(await asTenant("A", "SELECT tenant_id, timezone, run_input, enabled, last_run_at FROM hypercrawl.schedules")).toEqual([{ tenant_id: "A", timezone: "UTC", run_input: {}, enabled: true, last_run_at: null }]);
    expect(await asTenant("B", "SELECT tenant_id FROM hypercrawl.schedules")).toEqual([{ tenant_id: "B" }]);
    expect(await asTenant("", "SELECT id FROM hypercrawl.schedules")).toEqual([]);
    expect(await asTenant("A", "UPDATE hypercrawl.schedules SET enabled=false WHERE tenant_id='B' RETURNING id")).toEqual([]);
    await expect(asTenant("A", "INSERT INTO hypercrawl.schedules(tenant_id, cron, run_kind, next_run_at) VALUES ('B', '* * * * *', 'crawl', now())")).rejects.toMatchObject({ code: "42501" });
  });
  it("forces RLS for an ordinary table owner", async () => {
    const c = env!.admin;
    await c.query("CREATE ROLE schedules_owner NOLOGIN; GRANT USAGE ON SCHEMA hypercrawl TO schedules_owner; ALTER TABLE hypercrawl.schedules OWNER TO schedules_owner");
    await c.query("BEGIN");
    try {
      await c.query("SET LOCAL ROLE schedules_owner");
      expect((await c.query("SELECT id FROM hypercrawl.schedules")).rows).toEqual([]);
    } finally { await c.query("ROLLBACK"); }
  });
});
