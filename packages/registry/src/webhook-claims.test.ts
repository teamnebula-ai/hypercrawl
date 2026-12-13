import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { withTenantContext } from "@hypercrawl/db";
import { WebhookStore } from "./webhooks.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

// Webhook signing secrets are sealed at rest (crypto.ts keyring).
process.env.SESSION_ENC_KEY ??= Buffer.alloc(32, 9).toString("base64");

describe.skipIf(!hasContainerRuntime())("Webhook delivery restricted claims", () => {
  let env: RuntimeTestEnv, store: WebhookStore;
  const t0 = new Date("2026-06-01T00:00:00Z");
  const input = { event: "run.succeeded" as const, url: "https://1.1.1.1/hook", secret: "test-secret" };
  beforeAll(async () => { env = await startRuntimeTestDb(); store = new WebhookStore(env.db); }, 180_000);
  beforeEach(async () => {
    await env.admin.query("DELETE FROM hypercrawl.webhook_deliveries; DELETE FROM hypercrawl.webhooks; UPDATE hypercrawl.tenants SET deleted_at=NULL");
  });
  afterAll(async () => { await stopRuntimeTestDb(env); });
  async function queue(tenantId = "A", enabled = true) {
    const hook = await store.create(tenantId, { ...input, enabled });
    const delivery = await store.enqueue(tenantId, { webhookId: hook.id, runId: null }, t0);
    return { hook, delivery };
  }

  it("returns the original joined shape, honors limits and excludes future deliveries", async () => {
    const { hook, delivery } = await queue();
    await store.enqueue("A", { webhookId: hook.id, runId: null }, new Date(t0.getTime() + 1000));
    const [claim] = await new WebhookStore().claimDue(t0, 1, 1000);
    expect(claim).toMatchObject({ id: delivery.id, tenantId: "A", webhookId: hook.id, runId: null, attempt: 0, event: input.event, url: input.url, secret: input.secret });
    expect(claim!.claimToken).toMatch(/^[0-9a-f-]{36}$/i);
    expect(await store.getDelivery("A", delivery.id)).toMatchObject({ status: "processing", claimToken: claim!.claimToken, claimExpiresAt: new Date(t0.getTime() + 1000) });
    expect(await store.claimDue(t0)).toEqual([]);
  });

  it("claims each delivery once across concurrent restricted workers", async () => {
    const { hook, delivery } = await queue();
    const rows = [delivery, ...await Promise.all(Array.from({ length: 4 }, () => store.enqueue("A", { webhookId: hook.id, runId: null }, t0)))];
    const claims = (await Promise.all(Array.from({ length: 6 }, () => store.claimDue(t0, 2)))).flat();
    expect(new Set(claims.map((row) => row.id))).toEqual(new Set(rows.map((row) => row.id)));
    expect(claims).toHaveLength(5);
    expect(await store.claimDue(t0)).toEqual([]);
  });

  it("skips a locked delivery and claims another from its tenant", async () => {
    const { hook, delivery } = await queue(), second = await store.enqueue("A", { webhookId: hook.id, runId: null }, t0);
    await env.admin.query("BEGIN");
    await env.admin.query("SELECT id FROM hypercrawl.webhook_deliveries WHERE id=$1 FOR UPDATE", [delivery.id]);
    try { expect((await store.claimDue(t0)).map((row) => row.id)).toEqual([second.id]); }
    finally { await env.admin.query("ROLLBACK"); }
  });

  it("leaves disabled subscriptions pending until enabled", async () => {
    const { hook, delivery } = await queue("A", false);
    expect(await store.claimDue(t0)).toEqual([]);
    expect((await store.getDelivery("A", delivery.id))?.status).toBe("pending");
    await env.admin.query("UPDATE hypercrawl.webhooks SET enabled=true WHERE id=$1", [hook.id]);
    expect((await store.claimDue(t0))[0]?.id).toBe(delivery.id);
  });

  it("skips deleted tenants and preserves their pending rows", async () => {
    const dead = await queue("A"), live = await queue("B");
    await env.admin.query("UPDATE hypercrawl.tenants SET deleted_at=clock_timestamp() WHERE id='A'");
    expect((await store.claimDue(t0)).map((row) => row.id)).toEqual([live.delivery.id]);
    expect((await env.admin.query("SELECT status,claim_token FROM hypercrawl.webhook_deliveries WHERE id=$1", [dead.delivery.id])).rows)
      .toEqual([{ status: "pending", claim_token: null }]);
  });

  it("skips a tenant locked for deletion before locking its delivery", async () => {
    await queue("A"); const live = await queue("B");
    await env.admin.query("BEGIN; UPDATE hypercrawl.tenants SET deleted_at=clock_timestamp() WHERE id='A'");
    try { expect((await store.claimDue(t0)).map((row) => row.id)).toEqual([live.delivery.id]); }
    finally { await env.admin.query("ROLLBACK"); }
  });

  it("skips a webhook locked for disabling while claiming another of the same tenant", async () => {
    const held = await queue(), live = await queue();
    await env.admin.query("BEGIN");
    await env.admin.query("UPDATE hypercrawl.webhooks SET enabled=false WHERE id=$1", [held.hook.id]);
    try { expect((await store.claimDue(t0)).map((row) => row.id)).toEqual([live.delivery.id]); }
    finally { await env.admin.query("ROLLBACK"); }
  });

  it("reclaims precisely at lease expiry with a different token", async () => {
    const { delivery } = await queue(), [first] = await store.claimDue(t0, 50, 1000);
    expect(await store.claimDue(new Date(t0.getTime() + 999))).toEqual([]);
    const [second] = await store.claimDue(new Date(t0.getTime() + 1000), 50, 1000);
    expect(second!.id).toBe(delivery.id);
    expect(second!.claimToken).not.toBe(first!.claimToken);
  });

  it("denies signing-secret worker scans through the app role without claiming deliveries", async () => {
    const foreign = await queue("B"), own = await queue("A");
    await expect(withTenantContext("A", (tx) => new WebhookStore(tx).claimDue(t0)))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    for (const queued of [foreign, own]) {
      const row = await store.getDelivery(queued.delivery.tenantId, queued.delivery.id);
      expect(row).toMatchObject({ status: "pending", attempt: 0, claimToken: null });
    }
    expect((await store.claimDue(t0)).map((row) => row.id).sort())
      .toEqual([own.delivery.id, foreign.delivery.id].sort());
  });

  it("validates lease, limit and clock inputs before claiming", async () => {
    const { delivery } = await queue();
    for (const lease of [0, -1, 0.5, NaN, Infinity]) await expect(store.claimDue(t0, 50, lease)).rejects.toThrow(/lease/i);
    for (const limit of [0, -1, 0.5, NaN, Infinity, 2_147_483_648]) await expect(store.claimDue(t0, limit)).rejects.toThrow(/limit/i);
    await expect(store.claimDue(new Date(NaN))).rejects.toThrow(/clock/i);
    expect(await store.getDelivery("A", delivery.id)).toMatchObject({ status: "pending", claimToken: null });
  });

  it("uses the database clock after a pool wait crosses the due instant", async () => {
    const { delivery } = await queue();
    await env.admin.query("UPDATE hypercrawl.webhook_deliveries SET next_attempt_at=clock_timestamp()+interval '50 milliseconds' WHERE id=$1", [delivery.id]);
    const pool = new Pool({ connectionString: env.runtimeUri, options: "-c role=hypercrawl_service", max: 1 });
    const db = drizzle({ client: pool }) as unknown as typeof env.db, held = await pool.connect();
    const pending = new WebhookStore(db).claimDue(undefined, 50, 1000);
    let afterWait: Date;
    try { await env.admin.query("SELECT pg_sleep(0.1)"); afterWait = (await env.admin.query("SELECT clock_timestamp() AS now")).rows[0].now; }
    finally { held.release(); }
    try {
      expect((await pending)[0]?.id).toBe(delivery.id);
      expect((await store.getDelivery("A", delivery.id))!.claimExpiresAt!.getTime()).toBeGreaterThanOrEqual(afterWait!.getTime() + 1000);
    } finally { await pool.end(); }
  });

  it("snapshots an explicit clock before a restricted pool wait", async () => {
    const { delivery } = await queue();
    await env.admin.query("UPDATE hypercrawl.webhook_deliveries SET next_attempt_at=$2 WHERE id=$1", [delivery.id, new Date(t0.getTime() + 1000)]);
    const pool = new Pool({ connectionString: env.runtimeUri, options: "-c role=hypercrawl_service", max: 1 });
    const db = drizzle({ client: pool }) as unknown as typeof env.db, held = await pool.connect();
    const clock = new Date(t0), pending = new WebhookStore(db).claimDue(clock);
    clock.setTime(t0.getTime() + 10_000);
    held.release();
    try { expect(await pending).toEqual([]); }
    finally { await pool.end(); }
  });
});
