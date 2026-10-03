import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime, startRegistryTestDb, stopRegistryTestDb, type RegistryTestEnv } from "../../../registry/src/test-helpers.js";

import { asTenant, readAsOwner } from "./schema-test-helpers.js";
let env: RegistryTestEnv | undefined;
const RUN = hasContainerRuntime();
if (RUN) beforeAll(async () => {
  env = await startRegistryTestDb(["A", "B"]);
  await env.admin.query("INSERT INTO hypercrawl.schedules(tenant_id, cron, run_kind, next_run_at) VALUES ('A', '* * * * *', 'crawl', now()), ('B', '0 * * * *', 'acquire', now())");
}, 180_000);
if (RUN) afterAll(async () => stopRegistryTestDb(env));
describe.skipIf(!RUN)("schedule schema tenant isolation", () => {
  it("applies defaults and permits only own-tenant access", async () => {
    expect(await asTenant(env!, "A", "SELECT tenant_id, timezone, run_input, enabled, last_run_at FROM hypercrawl.schedules")).toEqual([{ tenant_id: "A", timezone: "UTC", run_input: {}, enabled: true, last_run_at: null }]);
    expect(await asTenant(env!, "B", "SELECT tenant_id FROM hypercrawl.schedules")).toEqual([{ tenant_id: "B" }]);
    expect(await asTenant(env!, "", "SELECT id FROM hypercrawl.schedules")).toEqual([]);
    expect(await asTenant(env!, "A", "UPDATE hypercrawl.schedules SET enabled=false WHERE tenant_id='B' RETURNING id")).toEqual([]);
    await expect(asTenant(env!, "A", "INSERT INTO hypercrawl.schedules(tenant_id, cron, run_kind, next_run_at) VALUES ('B', '* * * * *', 'crawl', now())")).rejects.toMatchObject({ code: "42501" });
  });
  it("forces RLS for an ordinary table owner", async () => {
    expect(await readAsOwner(env!, "schedules")).toEqual([]);
  });
  it("restores ownership and removes the role between repeated owner checks", async () => {
    const c = env!.admin;
    const owner = (await c.query("SELECT tableowner FROM pg_tables WHERE schemaname='hypercrawl' AND tablename='schedules'")).rows;
    expect(await readAsOwner(env!, "schedules")).toEqual([]);
    expect(await readAsOwner(env!, "schedules")).toEqual([]);
    expect((await c.query("SELECT tableowner FROM pg_tables WHERE schemaname='hypercrawl' AND tablename='schedules'")).rows).toEqual(owner);
    expect((await c.query("SELECT rolname FROM pg_roles WHERE rolname='schedules_test_owner'")).rows).toEqual([]);
  });
});
