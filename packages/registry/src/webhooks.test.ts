/**
 * WebhookStore tests — against an EPHEMERAL Postgres (testcontainers).
 *
 * Proves: create; forEvent selects enabled subscriptions for an event;
 * enqueue makes a pending delivery due now; claimDue returns due pending
 * deliveries joined with their webhook (url/secret/event) and excludes future
 * ones; markDelivered / reschedule / markFailed advance the lifecycle.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { WebhookStore } from "./webhooks.js";
import { RunStore } from "./runs.js";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "./test-helpers.js";

const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let store: WebhookStore;
let runStore: RunStore;
const URL_A = "https://93.184.216.34/";
const URL_B = "https://1.1.1.1/";
const URL_C = "https://8.8.8.8/";

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["local", "other"]);
    store = new WebhookStore(env.db);
    runStore = new RunStore(env.db);
  }, 180_000);

  beforeEach(async () => {
    await env.admin.query("DELETE FROM webhook_deliveries");
    await env.admin.query("DELETE FROM webhooks");
    await env.admin.query("DELETE FROM runs");
  });

  afterAll(async () => {
    await stopRegistryTestDb(env);
  });
}

describe.skipIf(!RUN)("WebhookStore", () => {
  it("forEvent returns only enabled webhooks subscribed to the event", async () => {
    await store.create("local", { event: "run.succeeded", url: URL_A, secret: "s" });
    await store.create("local", { event: "run.failed", url: URL_B, secret: "s" });
    await store.create("local", {
      event: "run.succeeded",
      url: URL_C,
      secret: "s",
      enabled: false,
    });
    const hooks = await store.forEvent("local", "run.succeeded");
    expect(hooks.map((h) => h.url)).toEqual([URL_A]);
  });

  it("enqueue creates a pending delivery that is due immediately", async () => {
    const wh = await store.create("local", { event: "run.succeeded", url: URL_A, secret: "s" });
    const run = await runStore.enqueue("local", "crawl", {});
    await store.enqueue("local", { webhookId: wh.id, runId: run.id });
    const due = await store.claimDue(new Date(), 10);
    expect(due).toHaveLength(1);
    expect(due[0]!.url).toBe(URL_A);
    expect(due[0]!.secret).toBe("s");
    expect(due[0]!.event).toBe("run.succeeded");
    expect(due[0]!.runId).toBe(run.id);
    expect(due[0]!.attempt).toBe(0);
    expect(due[0]!.claimToken).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it("claimDue excludes deliveries whose next_attempt_at is in the future", async () => {
    const wh = await store.create("local", { event: "run.succeeded", url: URL_A, secret: "s" });
    const d = await store.enqueue("local", { webhookId: wh.id, runId: null });
    const future = new Date(Date.now() + 60_000);
    const [claimed] = await store.claimDue(new Date(), 10);
    await store.reschedule(d.id, claimed!.claimToken, 1, future);
    expect(await store.claimDue(new Date(), 10)).toHaveLength(0);
    expect(await store.claimDue(new Date(Date.now() + 120_000), 10)).toHaveLength(1);
  });

  it("markDelivered records the response status and ends the lifecycle", async () => {
    const wh = await store.create("local", { event: "run.succeeded", url: URL_A, secret: "s" });
    const d = await store.enqueue("local", { webhookId: wh.id, runId: null });
    const [claimed] = await store.claimDue(new Date(), 10);
    await store.markDelivered(d.id, claimed!.claimToken, 200);
    const row = await store.getDelivery("local", d.id);
    expect(row!.status).toBe("delivered");
    expect(row!.responseStatus).toBe(200);
    expect(await store.claimDue(new Date(), 10)).toHaveLength(0);
  });

  it("markFailed ends the lifecycle without further retries", async () => {
    const wh = await store.create("local", { event: "run.succeeded", url: URL_A, secret: "s" });
    const d = await store.enqueue("local", { webhookId: wh.id, runId: null });
    const [claimed] = await store.claimDue(new Date(), 10);
    await store.markFailed(d.id, claimed!.claimToken, 500);
    const row = await store.getDelivery("local", d.id);
    expect(row!.status).toBe("failed");
    expect(await store.claimDue(new Date(Date.now() + 1e9), 10)).toHaveLength(0);
  });

  it("leases a due delivery to only one concurrent worker", async () => {
    const wh = await store.create("local", { event: "run.succeeded", url: URL_A, secret: "s" });
    await store.enqueue("local", { webhookId: wh.id, runId: null });

    const claims = await Promise.all([
      store.claimDue(new Date(), 10),
      store.claimDue(new Date(), 10),
    ]);

    expect(claims.flat()).toHaveLength(1);
  });
});
