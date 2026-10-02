import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime, startRegistryTestDb, stopRegistryTestDb, type RegistryTestEnv } from "../../../registry/src/test-helpers.js";
import { asTenant, readAsOwner } from "./schema-test-helpers.js";
let env: RegistryTestEnv | undefined, hookB: string;
const RUN = hasContainerRuntime();
if (RUN) beforeAll(async () => {
  env = await startRegistryTestDb(["A", "B"]);
  const hooks = (await env.admin.query("INSERT INTO hypercrawl.webhooks(tenant_id,event,url,secret) VALUES ('A','run.failed','https://example.com','a'),('B','run.failed','https://example.org','b') RETURNING id")).rows;
  hookB = hooks[1].id;
  await env.admin.query("INSERT INTO hypercrawl.webhook_deliveries(tenant_id,webhook_id) VALUES ('A',$1),('B',$2)", [hooks[0].id, hookB]);
}, 180_000);
if (RUN) afterAll(async () => stopRegistryTestDb(env));
describe.skipIf(!RUN)("delivery schema tenancy", () => {
  it("allows own rows and rejects foreign subscriptions", async () => {
    expect(await asTenant(env!, "A", "SELECT tenant_id FROM hypercrawl.webhook_deliveries")).toEqual([{ tenant_id: "A" }]);
    expect(await asTenant(env!, "B", "SELECT tenant_id FROM hypercrawl.webhook_deliveries")).toEqual([{ tenant_id: "B" }]);
    expect(await asTenant(env!, "", "SELECT id FROM hypercrawl.webhook_deliveries")).toEqual([]);
    await expect(asTenant(env!, "A", "INSERT INTO hypercrawl.webhook_deliveries(tenant_id,webhook_id) VALUES ('A',$1)", [hookB])).rejects.toMatchObject({ code: "23503", constraint: "deliveries_tenant_webhook_fk" });
  });
  it("cascades subscription deletion", async () => {
    const c = env!.admin;
    await c.query("BEGIN");
    try {
      await c.query("DELETE FROM hypercrawl.webhooks WHERE id=$1", [hookB]);
      expect((await c.query("SELECT id FROM hypercrawl.webhook_deliveries WHERE webhook_id=$1", [hookB])).rows).toEqual([]);
    } finally { await c.query("ROLLBACK"); }
  });
  it("forces owner isolation", async () => {
    expect(await readAsOwner(env!, "webhook_deliveries")).toEqual([]);
  });
});
