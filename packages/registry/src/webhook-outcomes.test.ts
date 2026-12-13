import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { withTenantContext } from "@hypercrawl/db";
import { WebhookStore } from "./webhooks.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

// Webhook signing secrets are sealed at rest (crypto.ts keyring).
process.env.SESSION_ENC_KEY ??= Buffer.alloc(32, 9).toString("base64");

describe.skipIf(!hasContainerRuntime())("Webhook delivery fenced outcomes", () => {
  let env: RuntimeTestEnv, store: WebhookStore;
  const t0 = new Date("2026-06-01T00:00:00Z"), live = new Date(t0.getTime() + 500), expired = new Date(t0.getTime() + 1000);
  const input = { event: "run.succeeded" as const, url: "https://1.1.1.1/hook", secret: "fixture-signing-secret" };
  const operations = ["delivered", "failed", "reschedule"] as const;
  type Operation = typeof operations[number];
  beforeAll(async () => { env = await startRuntimeTestDb(); store = new WebhookStore(env.db); }, 180_000);
  beforeEach(async () => {
    await env.admin.query("DELETE FROM hypercrawl.webhook_deliveries; DELETE FROM hypercrawl.webhooks; UPDATE hypercrawl.tenants SET deleted_at=NULL");
  });
  afterAll(async () => { await stopRuntimeTestDb(env); });
  async function claimed(tenantId = "A") {
    const hook = await store.create(tenantId, input), row = await store.enqueue(tenantId, { webhookId: hook.id, runId: null }, t0);
    const [claim] = await store.claimDue(t0, 1, 1000);
    return { hook, row, claim: claim! };
  }
  function write(operation: Operation, id: string, token: string, now?: Date, client = store) {
    if (operation === "delivered") return client.markDelivered(id, token, 204, now);
    if (operation === "failed") return client.markFailed(id, token, 502, now);
    return client.reschedule(id, token, 1, new Date(t0.getTime() + 10_000), 503, now);
  }
  async function state(id: string) {
    return (await env.admin.query("SELECT status,attempt,response_status,claim_token FROM hypercrawl.webhook_deliveries WHERE id=$1", [id])).rows[0];
  }
  async function observeWait(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      await env.admin.query("SELECT pg_stat_clear_snapshot()");
      const result = await env.admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename='runtime_test_login' AND wait_event_type='Lock'");
      if (result.rows[0].n > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("Native runtime lock wait was not observed");
  }

  it.each(operations)("returns actual success once for %s and records its result", async (operation) => {
    const { row, claim } = await claimed();
    expect(await write(operation, row.id, claim.claimToken, live)).toBe(true);
    expect(await write(operation, row.id, claim.claimToken, live)).toBe(false);
    const status = operation === "reschedule" ? "pending" : operation;
    expect(await state(row.id)).toMatchObject({ status, claim_token: null, attempt: operation === "reschedule" ? 1 : 0,
      response_status: operation === "delivered" ? 204 : operation === "failed" ? 502 : 503 });
    const stored = await store.getDelivery("A", row.id);
    expect(stored?.claimExpiresAt).toBeNull();
    if (operation === "reschedule") expect(stored?.nextAttemptAt).toEqual(new Date(t0.getTime() + 10_000));
  });

  it.each(["failed", "reschedule"] as const)("preserves an omitted response status for %s", async (operation) => {
    const { row, claim } = await claimed();
    await env.admin.query("UPDATE hypercrawl.webhook_deliveries SET response_status=429 WHERE id=$1", [row.id]);
    const result = operation === "failed"
      ? await store.markFailed(row.id, claim.claimToken, undefined, live)
      : await store.reschedule(row.id, claim.claimToken, 1, t0, undefined, live);
    expect(result).toBe(true);
    expect((await state(row.id)).response_status).toBe(429);
  });

  it.each(operations)("fences %s exactly at expiry before any reclaim", async (operation) => {
    const { row, claim } = await claimed();
    const result = await write(operation, row.id, claim.claimToken, expired);
    expect(await state(row.id)).toEqual({ status: "processing", attempt: 0, response_status: null, claim_token: claim.claimToken });
    expect(result).toBe(false);
  });

  it("rejects a reclaimed or unknown token and leaves the new claim intact", async () => {
    const { row, claim } = await claimed(), [current] = await store.claimDue(expired, 1, 1000);
    expect(await write("delivered", row.id, claim.claimToken, expired)).toBe(false);
    expect(await write("failed", row.id, randomUUID(), expired)).toBe(false);
    expect(await write("failed", randomUUID(), randomUUID(), expired)).toBe(false);
    expect((await state(row.id)).claim_token).toBe(current!.claimToken);
    expect(await write("delivered", row.id, current!.claimToken, expired)).toBe(true);
  });

  it.each(operations)("blocks %s for a disabled webhook", async (operation) => {
    const { hook, row, claim } = await claimed();
    await env.admin.query("UPDATE hypercrawl.webhooks SET enabled=false WHERE id=$1", [hook.id]);
    const result = await write(operation, row.id, claim.claimToken, live);
    expect((await state(row.id)).status).toBe("processing");
    expect(result).toBe(false);
  });

  it.each(operations)("blocks %s for a deleted tenant", async (operation) => {
    const { row, claim } = await claimed();
    await env.admin.query("UPDATE hypercrawl.tenants SET deleted_at=clock_timestamp() WHERE id='A'");
    const result = await write(operation, row.id, claim.claimToken, live);
    expect((await state(row.id)).status).toBe("processing");
    expect(result).toBe(false);
  });

  it("keeps injected app outcomes inside their real RLS scope", async () => {
    const { row, claim } = await claimed("B");
    expect(await withTenantContext("A", (tx) => write("failed", row.id, claim.claimToken, live, new WebhookStore(tx)))).toBe(false);
    expect((await state(row.id)).status).toBe("processing");
    expect(await withTenantContext("B", (tx) => write("delivered", row.id, claim.claimToken, live, new WebhookStore(tx)))).toBe(true);
  });

  it("holds tenant and webhook SHARE before waiting for delivery UPDATE", async () => {
    const { hook, row, claim } = await claimed();
    await env.admin.query("BEGIN");
    await env.admin.query("SELECT id FROM hypercrawl.webhook_deliveries WHERE id=$1 FOR UPDATE", [row.id]);
    const pending = write("delivered", row.id, claim.claimToken, live);
    try {
      await observeWait();
      await expect(env.pool.query("SELECT id FROM hypercrawl.tenants WHERE id='A' FOR UPDATE NOWAIT")).rejects.toMatchObject({ code: "55P03" });
      await expect(env.pool.query("SELECT id FROM hypercrawl.webhooks WHERE id=$1 FOR UPDATE NOWAIT", [hook.id])).rejects.toMatchObject({ code: "55P03" });
    } finally { await env.admin.query("COMMIT"); }
    expect(await pending).toBe(true);
  });

  it("checks the database clock after a delivery-lock wait crosses expiry", async () => {
    const { row, claim } = await claimed();
    await env.admin.query("BEGIN");
    await env.admin.query("UPDATE hypercrawl.webhook_deliveries SET claim_expires_at=clock_timestamp()+interval '150 milliseconds' WHERE id=$1", [row.id]);
    const pending = write("delivered", row.id, claim.claimToken);
    try { await observeWait(); await env.admin.query("SELECT pg_sleep(0.25)"); }
    finally { await env.admin.query("COMMIT"); }
    const result = await pending;
    expect((await state(row.id)).status).toBe("processing");
    expect(result).toBe(false);
  });

  it("rejects when disabling commits during a webhook wait", async () => {
    const { hook, row, claim } = await claimed();
    await env.admin.query("BEGIN");
    await env.admin.query("UPDATE hypercrawl.webhooks SET enabled=false WHERE id=$1", [hook.id]);
    const pending = write("failed", row.id, claim.claimToken, live);
    try { await observeWait(); }
    finally { await env.admin.query("COMMIT"); }
    expect(await pending).toBe(false);
    expect((await state(row.id)).status).toBe("processing");
  });

  it("rejects when tenant deletion commits during a tenant wait", async () => {
    const { row, claim } = await claimed();
    await env.admin.query("BEGIN");
    await env.admin.query("UPDATE hypercrawl.tenants SET deleted_at=clock_timestamp() WHERE id='A'");
    const pending = write("failed", row.id, claim.claimToken, live);
    try { await observeWait(); }
    finally { await env.admin.query("COMMIT"); }
    expect(await pending).toBe(false);
    expect((await state(row.id)).status).toBe("processing");
  });

  it("checks production expiry after a restricted pool wait", async () => {
    const { row, claim } = await claimed();
    await env.admin.query("UPDATE hypercrawl.webhook_deliveries SET claim_expires_at=clock_timestamp()+interval '100 milliseconds' WHERE id=$1", [row.id]);
    const pool = new Pool({ connectionString: env.runtimeUri, options: "-c role=hypercrawl_service", max: 1 });
    const db = drizzle({ client: pool }) as unknown as typeof env.db, held = await pool.connect();
    const pending = write("failed", row.id, claim.claimToken, undefined, new WebhookStore(db));
    try { await env.admin.query("SELECT pg_sleep(0.2)"); }
    finally { held.release(); }
    try { expect(await pending).toBe(false); expect((await state(row.id)).status).toBe("processing"); }
    finally { await pool.end(); }
  });

  it("snapshots explicit outcome and retry clocks before a delivery wait", async () => {
    const { row, claim } = await claimed(), clock = new Date(live), retry = new Date(t0.getTime() + 10_000);
    await env.admin.query("BEGIN");
    await env.admin.query("SELECT id FROM hypercrawl.webhook_deliveries WHERE id=$1 FOR UPDATE", [row.id]);
    const pending = store.reschedule(row.id, claim.claimToken, 1, retry, undefined, clock);
    try { await observeWait(); clock.setTime(expired.getTime()); retry.setUTCFullYear(2030); }
    finally { await env.admin.query("COMMIT"); }
    expect(await pending).toBe(true);
    expect((await store.getDelivery("A", row.id))?.nextAttemptAt).toEqual(new Date(t0.getTime() + 10_000));
  });

  it("rejects invalid counters, HTTP status, identifiers and clocks before writes", async () => {
    const { row, claim } = await claimed();
    for (const status of [0, 600, -1, NaN, Infinity, 1.5]) {
      await expect(store.markDelivered(row.id, claim.claimToken, status, live)).rejects.toThrow(/status/i);
      await expect(store.markFailed(row.id, claim.claimToken, status, live)).rejects.toThrow(/status/i);
      await expect(store.reschedule(row.id, claim.claimToken, 1, t0, status, live)).rejects.toThrow(/status/i);
    }
    for (const attempt of [-1, 1.5, NaN, 2_147_483_648]) await expect(store.reschedule(row.id, claim.claimToken, attempt, t0, undefined, live)).rejects.toThrow(/attempt/i);
    await expect(store.reschedule(row.id, claim.claimToken, 1, new Date(NaN), undefined, live)).rejects.toThrow(/clock/i);
    await expect(store.reschedule(row.id, claim.claimToken, 1, undefined as unknown as Date, undefined, live)).rejects.toThrow(/clock/i);
    await expect(store.markDelivered(row.id, claim.claimToken, undefined as unknown as number, live)).rejects.toThrow(/status/i);
    await expect(store.markFailed(row.id, claim.claimToken, undefined, new Date(NaN))).rejects.toThrow(/clock/i);
    await expect(store.markFailed("invalid", claim.claimToken, undefined, live)).rejects.toThrow(/identifier/i);
    await expect(store.markFailed(row.id, "invalid", undefined, live)).rejects.toThrow(/identifier/i);
    expect(await state(row.id)).toEqual({ status: "processing", attempt: 0, response_status: null, claim_token: claim.claimToken });
  });
});
