import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime, startRegistryTestDb, stopRegistryTestDb, type RegistryTestEnv } from "../../../registry/src/test-helpers.js";
let env: RegistryTestEnv | undefined;
const RUN = hasContainerRuntime();
if (RUN) beforeAll(async () => {
  env = await startRegistryTestDb(["A", "B"]);
  await env.admin.query("INSERT INTO hypercrawl.webhooks(tenant_id, event, url, secret) VALUES ('A', 'run.succeeded', 'https://example.com', 'a'), ('B', 'run.failed', 'https://example.org', 'b')");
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
describe.skipIf(!RUN)("webhook schema tenant isolation", () => {
  it("scopes secrets and writes to the current tenant", async () => {
    expect(await asTenant("A", "SELECT secret, enabled FROM hypercrawl.webhooks")).toEqual([{ secret: "a", enabled: true }]);
    expect(await asTenant("B", "SELECT secret FROM hypercrawl.webhooks")).toEqual([{ secret: "b" }]);
    expect(await asTenant("", "SELECT secret FROM hypercrawl.webhooks")).toEqual([]);
    expect(await asTenant("A", "UPDATE hypercrawl.webhooks SET enabled=false WHERE tenant_id='B' RETURNING id")).toEqual([]);
    await expect(asTenant("A", "INSERT INTO hypercrawl.webhooks(tenant_id, event, url, secret) VALUES ('B', 'run.failed', 'https://example.com', 'wrong')")).rejects.toMatchObject({ code: "42501" });
  });
  it("forces RLS for an ordinary owner", async () => {
    const c = env!.admin;
    await c.query("CREATE ROLE webhooks_owner NOLOGIN; GRANT USAGE ON SCHEMA hypercrawl TO webhooks_owner; ALTER TABLE hypercrawl.webhooks OWNER TO webhooks_owner");
    await c.query("BEGIN");
    try {
      await c.query("SET LOCAL ROLE webhooks_owner");
      expect((await c.query("SELECT secret FROM hypercrawl.webhooks")).rows).toEqual([]);
    } finally { await c.query("ROLLBACK"); }
  });
});
