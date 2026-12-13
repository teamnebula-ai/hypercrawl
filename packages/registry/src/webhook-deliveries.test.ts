import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withTenantContext } from "@hypercrawl/db";
import { WebhookStore } from "./webhooks.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

// Webhook signing secrets are sealed at rest (crypto.ts keyring).
process.env.SESSION_ENC_KEY ??= Buffer.alloc(32, 9).toString("base64");

describe.skipIf(!hasContainerRuntime())("Webhook delivery admission", () => {
  let env: RuntimeTestEnv, store: WebhookStore;
  const t0 = new Date("2026-06-01T00:00:00Z");
  const hookInput = { event: "run.succeeded" as const, url: "https://1.1.1.1/hook", secret: "fixture-signing-secret" };
  beforeAll(async () => { env = await startRuntimeTestDb(); store = new WebhookStore(env.db); }, 180_000);
  beforeEach(async () => {
    await env.admin.query("DELETE FROM hypercrawl.webhook_deliveries; DELETE FROM hypercrawl.webhooks; DELETE FROM hypercrawl.runs; UPDATE hypercrawl.tenants SET deleted_at=NULL");
  });
  afterAll(async () => { await stopRuntimeTestDb(env); });
  async function seedRun(tenantId = "A"): Promise<string> {
    const id = randomUUID();
    await env.admin.query("INSERT INTO hypercrawl.runs (id,tenant_id,kind) VALUES ($1,$2,'crawl')", [id, tenantId]);
    return id;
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

  it("queues optional run associations with pending defaults through the restricted service client", async () => {
    const hook = await store.create("A", hookInput), runId = await seedRun();
    const associated = await new WebhookStore().enqueue("A", { webhookId: hook.id, runId }, t0);
    const manual = await store.enqueue("A", { webhookId: hook.id, runId: null }, t0);
    expect(associated).toMatchObject({ tenantId: "A", webhookId: hook.id, runId, status: "pending", attempt: 0, nextAttemptAt: t0, claimToken: null });
    expect(manual.runId).toBeNull();
    expect(await store.getDelivery("A", associated.id)).toEqual(associated);
    expect(await store.getDelivery("B", associated.id)).toBeNull();
  });

  it("deduplicates repeated and concurrent associated-run admission without resetting state", async () => {
    const hook = await store.create("A", hookInput), runId = await seedRun();
    const first = await store.enqueue("A", { webhookId: hook.id, runId }, t0);
    await env.admin.query("UPDATE hypercrawl.webhook_deliveries SET status='delivered',response_status=204 WHERE id=$1", [first.id]);
    const replay = await Promise.all(Array.from({ length: 4 }, () => store.enqueue("A", { webhookId: hook.id, runId }, new Date(t0.getTime() + 1000))));
    expect(new Set(replay.map((row) => row.id))).toEqual(new Set([first.id]));
    expect(replay.every((row) => row.status === "delivered" && row.responseStatus === 204 && row.nextAttemptAt.getTime() === t0.getTime())).toBe(true);
  });

  it("retains distinct manual deliveries and accepts a disabled hook without claiming it", async () => {
    const hook = await store.create("A", { ...hookInput, enabled: false });
    const manual = await Promise.all([store.enqueue("A", { webhookId: hook.id, runId: null }), store.enqueue("A", { webhookId: hook.id, runId: null })]);
    expect(new Set(manual.map((row) => row.id)).size).toBe(2);
    expect(manual.every((row) => row.status === "pending")).toBe(true);
  });

  it("rejects foreign and unknown references before writes", async () => {
    const a = await store.create("A", hookInput), b = await store.create("B", hookInput), foreignRun = await seedRun("B");
    await expect(store.enqueue("A", { webhookId: b.id, runId: null })).rejects.toThrow(/webhook.*unavailable/i);
    await expect(store.enqueue("A", { webhookId: randomUUID(), runId: null })).rejects.toThrow(/webhook.*unavailable/i);
    await expect(store.enqueue("A", { webhookId: a.id, runId: foreignRun })).rejects.toThrow(/run.*unavailable/i);
    await expect(store.enqueue("A", { webhookId: a.id, runId: randomUUID() })).rejects.toThrow(/run.*unavailable/i);
    expect((await env.admin.query("SELECT count(*)::int AS n FROM hypercrawl.webhook_deliveries")).rows[0].n).toBe(0);
  });

  it("rejects malformed identifiers and clocks before querying", async () => {
    const hook = await store.create("A", hookInput);
    await expect(store.enqueue("A", { webhookId: "invalid", runId: null })).rejects.toThrow(/identifier/i);
    await expect(store.enqueue("A", { webhookId: hook.id, runId: "invalid" })).rejects.toThrow(/identifier/i);
    await expect(store.enqueue("A", { webhookId: hook.id, runId: null }, new Date(NaN))).rejects.toThrow(/clock/i);
    expect((await env.admin.query("SELECT count(*)::int AS n FROM hypercrawl.webhook_deliveries")).rows[0].n).toBe(0);
  });

  it("enforces app scope for both associated-run and manual deliveries", async () => {
    const hook = await store.create("B", hookInput), runId = await seedRun("B");
    const row = await withTenantContext("B", (tx) => new WebhookStore(tx).enqueue("B", { webhookId: hook.id, runId }, t0));
    expect(await withTenantContext("A", (tx) => new WebhookStore(tx).getDelivery("B", row.id))).toBeNull();
    await expect(withTenantContext("A", (tx) => new WebhookStore(tx).enqueue("B", { webhookId: hook.id, runId: null }))).rejects.toThrow(/tenant.*unavailable/i);
    const a = await store.create("A", hookInput);
    await expect(withTenantContext("A", (tx) => new WebhookStore(tx).enqueue("A", { webhookId: a.id, runId }))).rejects.toThrow(/run.*unavailable/i);
  });

  it("hides retained deliveries and rejects admission after tenant deletion", async () => {
    const hook = await store.create("A", hookInput), row = await store.enqueue("A", { webhookId: hook.id, runId: null }, t0);
    await env.admin.query("UPDATE hypercrawl.tenants SET deleted_at=clock_timestamp() WHERE id='A'");
    expect(await store.getDelivery("A", row.id)).toBeNull();
    await expect(store.enqueue("A", { webhookId: hook.id, runId: null })).rejects.toThrow(/tenant.*unavailable/i);
  });

  it("holds tenant SHARE before waiting for an associated run", async () => {
    const hook = await store.create("A", hookInput), runId = await seedRun();
    await env.admin.query("BEGIN");
    await env.admin.query("SELECT id FROM hypercrawl.runs WHERE id=$1 FOR UPDATE", [runId]);
    const pending = store.enqueue("A", { webhookId: hook.id, runId }, t0);
    try {
      await observeWait();
      await expect(env.pool.query("SELECT id FROM hypercrawl.tenants WHERE id='A' FOR UPDATE NOWAIT")).rejects.toMatchObject({ code: "55P03" });
    } finally { await env.admin.query("COMMIT"); }
    expect((await pending).runId).toBe(runId);
  });

  it("holds the associated run before waiting for the webhook", async () => {
    const hook = await store.create("A", hookInput), runId = await seedRun();
    await env.admin.query("BEGIN");
    await env.admin.query("SELECT id FROM hypercrawl.webhooks WHERE id=$1 FOR UPDATE", [hook.id]);
    const pending = store.enqueue("A", { webhookId: hook.id, runId }, t0);
    try {
      await observeWait();
      await expect(env.pool.query("SELECT id FROM hypercrawl.runs WHERE id=$1 FOR UPDATE NOWAIT", [runId])).rejects.toMatchObject({ code: "55P03" });
    } finally { await env.admin.query("COMMIT"); }
    expect((await pending).runId).toBe(runId);
  });

  it("rejects admission when deletion commits during its observed tenant wait", async () => {
    const hook = await store.create("A", hookInput);
    await env.admin.query("BEGIN; UPDATE hypercrawl.tenants SET deleted_at=clock_timestamp() WHERE id='A'");
    const outcome = store.enqueue("A", { webhookId: hook.id, runId: null }, t0).then(() => null, (error: Error) => error);
    try { await observeWait(); }
    finally { await env.admin.query("COMMIT"); }
    expect((await outcome)?.message).toMatch(/tenant.*unavailable/i);
    expect((await env.admin.query("SELECT count(*)::int AS n FROM hypercrawl.webhook_deliveries")).rows[0].n).toBe(0);
  });

  it("snapshots input references and explicit clocks before a tenant wait", async () => {
    const a = await store.create("A", hookInput), b = await store.create("B", hookInput);
    const input = { webhookId: a.id, runId: null as string | null }, clock = new Date(t0);
    await env.admin.query("BEGIN; SELECT id FROM hypercrawl.tenants WHERE id='A' FOR UPDATE");
    const pending = store.enqueue("A", input, clock);
    try { await observeWait(); input.webhookId = b.id; clock.setUTCFullYear(2030); }
    finally { await env.admin.query("COMMIT"); }
    expect(await pending).toMatchObject({ webhookId: a.id, runId: null, nextAttemptAt: t0 });
  });

  it("chooses the production database clock after a restricted pool connection wait", async () => {
    const hook = await store.create("A", hookInput);
    const pool = new Pool({ connectionString: env.runtimeUri, options: "-c role=hypercrawl_service", max: 1 });
    const db = drizzle({ client: pool }) as unknown as typeof env.db;
    const held = await pool.connect();
    const pending = new WebhookStore(db).enqueue("A", { webhookId: hook.id, runId: null });
    let afterWait: Date;
    try { await env.admin.query("SELECT pg_sleep(0.05)"); afterWait = (await env.admin.query("SELECT clock_timestamp() AS now")).rows[0].now; }
    finally { held.release(); }
    try { expect((await pending).nextAttemptAt.getTime()).toBeGreaterThanOrEqual(afterWait!.getTime()); }
    finally { await pool.end(); }
  });
});
