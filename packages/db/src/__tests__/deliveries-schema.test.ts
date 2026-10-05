import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime, startRegistryTestDb, stopRegistryTestDb, type RegistryTestEnv } from "../../../registry/src/test-helpers.js";
import { asTenant, readAsOwner } from "./schema-test-helpers.js";
let env: RegistryTestEnv | undefined, hookB: string, runA: string, runB: string;
const RUN = hasContainerRuntime();
if (RUN) beforeAll(async () => {
  env = await startRegistryTestDb(["A", "B"]);
  const hooks = (await env.admin.query("INSERT INTO hypercrawl.webhooks(tenant_id,event,url,secret) VALUES ('A','run.failed','https://example.com','a'),('B','run.failed','https://example.org','b') RETURNING id")).rows;
  hookB = hooks[1].id;
  await env.admin.query("INSERT INTO hypercrawl.webhook_deliveries(tenant_id,webhook_id) VALUES ('A',$1),('B',$2)", [hooks[0].id, hookB]);
  const jobs = (await env.admin.query("INSERT INTO hypercrawl.runs(tenant_id,kind) VALUES ('A','crawl'),('B','crawl') RETURNING id")).rows;
  [runA, runB] = jobs.map((row) => row.id);
  await env.admin.query("UPDATE hypercrawl.webhook_deliveries SET run_id=$1 WHERE tenant_id='A'", [runA]);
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
  it("accepts own and absent run links but rejects a foreign run", async () => {
    expect(await asTenant(env!, "A", "SELECT run_id FROM hypercrawl.webhook_deliveries")).toEqual([{ run_id: runA }]);
    expect(await asTenant(env!, "B", "SELECT run_id FROM hypercrawl.webhook_deliveries")).toEqual([{ run_id: null }]);
    await expect(asTenant(env!, "A", "UPDATE hypercrawl.webhook_deliveries SET run_id=$1", [runB])).rejects.toMatchObject({ code: "23503", constraint: "deliveries_tenant_run_fk" });
  });
  it("cascades run deletion", async () => {
    const c = env!.admin;
    await c.query("BEGIN");
    try {
      await c.query("DELETE FROM hypercrawl.runs WHERE id=$1", [runA]);
      expect((await c.query("SELECT id FROM hypercrawl.webhook_deliveries WHERE run_id=$1", [runA])).rows).toEqual([]);
    } finally { await c.query("ROLLBACK"); }
  });
  it("defaults retry state and records an own-tenant response", async () => {
    expect(await asTenant(env!, "A", "SELECT status,attempt,response_status,created_at=next_attempt_at AS dated FROM hypercrawl.webhook_deliveries")).toEqual([{ status: "pending", attempt: 0, response_status: null, dated: true }]);
    expect(await asTenant(env!, "A", "UPDATE hypercrawl.webhook_deliveries SET status='delivered',attempt=1,response_status=204 RETURNING status,attempt,response_status")).toEqual([{ status: "delivered", attempt: 1, response_status: 204 }]);
  });
  it("stores claims and indexes expiry", async () => {
    expect(await asTenant(env!, "A", "SELECT claim_token,claim_expires_at FROM hypercrawl.webhook_deliveries")).toEqual([{ claim_token: null, claim_expires_at: null }]);
    const rows = await asTenant(env!, "A", "UPDATE hypercrawl.webhook_deliveries SET claim_token='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',claim_expires_at='2030-01-01T00:00:00Z' RETURNING claim_token,claim_expires_at");
    expect(rows).toEqual([{ claim_token: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", claim_expires_at: new Date("2030-01-01T00:00:00Z") }]);
    const index = (await env!.admin.query("SELECT indexdef FROM pg_indexes WHERE schemaname='hypercrawl' AND indexname='idx_webhook_deliveries_expired_claims'")).rows[0].indexdef;
    expect(index).toContain("WHERE (status = 'processing'::text)");
  });
  it("deduplicates run deliveries and indexes the due scan", async () => {
    const hook = (await env!.admin.query("SELECT id FROM hypercrawl.webhooks WHERE tenant_id='A'")).rows[0].id;
    await expect(asTenant(env!, "A", "INSERT INTO hypercrawl.webhook_deliveries(tenant_id,webhook_id,run_id) VALUES ('A',$1,$2)", [hook, runA])).rejects.toMatchObject({ code: "23505", constraint: "uq_webhook_deliveries_webhook_run" });
    const index = (await env!.admin.query("SELECT indexdef FROM pg_indexes WHERE schemaname='hypercrawl' AND indexname='idx_webhook_deliveries_status_next'")).rows[0].indexdef;
    expect(index).toContain("USING btree (status, next_attempt_at)");
  });
  it("forces owner isolation", async () => {
    expect(await readAsOwner(env!, "webhook_deliveries")).toEqual([]);
  });
});
