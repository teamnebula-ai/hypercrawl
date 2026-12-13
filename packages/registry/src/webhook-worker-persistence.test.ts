import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MockAgent } from "undici";
import { WebhookStore } from "./webhooks.js";
import { WebhookWorker } from "./webhook-worker.js";
import { createPinnedDeliveryFetch } from "./webhook-transport.js";
import { sign } from "./webhook-delivery.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

// Webhook signing secrets are sealed at rest (crypto.ts keyring).
process.env.SESSION_ENC_KEY ??= Buffer.alloc(32, 9).toString("base64");

describe.skipIf(!hasContainerRuntime())("Webhook worker restricted persistence", () => {
  let env: RuntimeTestEnv, store: WebhookStore;
  const now = new Date("2026-06-01T00:00:00Z"), secret = "fixture-secret";
  const target = { hostname: "1.1.1.1", addresses: [{ address: "1.1.1.1", family: 4 as const }] };
  beforeAll(async () => { env = await startRuntimeTestDb(); store = new WebhookStore(env.db); }, 180_000);
  beforeEach(async () => { await env.admin.query("DELETE FROM hypercrawl.webhook_deliveries; DELETE FROM hypercrawl.webhooks"); });
  afterAll(async () => { await stopRuntimeTestDb(env); });
  async function queue(tenantId: string) {
    const hook = await store.create(tenantId, { event: "run.succeeded", url: "https://1.1.1.1/hook", secret });
    return store.enqueue(tenantId, { webhookId: hook.id, runId: null }, now);
  }

  it("delivers each tenant's exact signed bytes and persists scoped acknowledgments", async () => {
    const a = await queue("A"), b = await queue("B"), bodies: Record<string, unknown>[] = [];
    const worker = new WebhookWorker({ store, resolve: async () => target, fetch: async (_url, init) => {
      expect(init.headers["X-HyperCrawl-Signature"]).toBe(sign(init.body, secret));
      expect(init.redirect).toBe("error"); expect(init.addresses).toEqual(target.addresses);
      bodies.push(JSON.parse(init.body)); return { status: 204, body: null };
    } });
    expect(await worker.tick(now)).toEqual({ delivered: 2, rescheduled: 0, failed: 0, claimLost: 0 });
    expect(new Set(bodies.map((body) => body.tenantId))).toEqual(new Set(["A", "B"]));
    expect(new Set(bodies.map((body) => body.deliveryId))).toEqual(new Set([a.id, b.id]));
    expect(await store.getDelivery("A", a.id)).toMatchObject({ status: "delivered", responseStatus: 204, claimToken: null });
    expect(await store.getDelivery("B", b.id)).toMatchObject({ status: "delivered", responseStatus: 204, claimToken: null });
    expect(await store.getDelivery("B", a.id)).toBeNull();
  });

  it("advances retry state for an actual Undici response outside the persistence status range", async () => {
    const row = await queue("A"), agent = new MockAgent(), errors: unknown[] = [];
    agent.disableNetConnect();
    agent.get("https://1.1.1.1").intercept({ path: "/hook", method: "POST" }).reply(700, "");
    const fetch = createPinnedDeliveryFetch(undefined, () => agent);
    const worker = new WebhookWorker({ store, fetch, batchSize: 1, concurrency: 1,
      resolve: async () => target, onError: (error) => { errors.push(error); } });
    try {
      expect(await worker.tick(now)).toEqual({ delivered: 0, rescheduled: 1, failed: 0, claimLost: 0 });
      expect(await store.getDelivery("A", row.id)).toMatchObject({ status: "pending", attempt: 1, responseStatus: null,
        claimToken: null, nextAttemptAt: new Date(now.getTime() + 60_000) });
      expect(errors).toEqual([expect.objectContaining({ message: "Unsupported webhook response status" })]);
      agent.assertNoPendingInterceptors();
    } finally { await agent.close().catch(() => {}); }
  });

  it("reports an expired real fence instead of counting an acknowledgment", async () => {
    const row = await queue("A");
    const worker = new WebhookWorker({ store, batchSize: 1, resolve: async () => target, fetch: async () => {
      await env.admin.query("UPDATE hypercrawl.webhook_deliveries SET claim_expires_at=$2 WHERE id=$1", [row.id, now]);
      return { status: 204, body: null };
    } });
    expect(await worker.tick(now)).toEqual({ delivered: 0, rescheduled: 0, failed: 0, claimLost: 1 });
    expect(await store.getDelivery("A", row.id)).toMatchObject({ status: "processing", responseStatus: null });
  });

  it("records bodyless success through pinned transport even when agent cleanup fails", async () => {
    const row = await queue("A"), errors: unknown[] = [], error = new Error("fixture cleanup failure");
    const fetch = createPinnedDeliveryFetch(async () => ({ status: 204 }),
      () => ({ close: async () => { throw error; } }));
    const worker = new WebhookWorker({ store, fetch, resolve: async () => target, onError: (failure) => { errors.push(failure); } });
    expect(await worker.tick(now)).toMatchObject({ delivered: 1, rescheduled: 0 });
    expect(await store.getDelivery("A", row.id)).toMatchObject({ status: "delivered", responseStatus: 204 });
    expect(errors).toEqual([error]);
  });
});
