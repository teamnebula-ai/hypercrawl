/**
 * WebhookStore tests — against an EPHEMERAL Postgres (testcontainers).
 *
 * Proves: create; forEvent selects enabled subscriptions for an event;
 * enqueue makes a pending delivery due now; claimDue returns due pending
 * deliveries joined with their webhook (url/secret/event) and excludes future
 * ones; markDelivered / reschedule / markFailed advance the lifecycle.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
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
const publicDns = vi.fn().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["local", "other"]);
    store = new WebhookStore(env.db, publicDns);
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
    await store.create("local", { event: "run.succeeded", url: "https://a/", secret: "s" });
    await store.create("local", { event: "run.failed", url: "https://b/", secret: "s" });
    await store.create("local", {
      event: "run.succeeded",
      url: "https://c/",
      secret: "s",
      enabled: false,
    });
    const hooks = await store.forEvent("local", "run.succeeded");
    expect(hooks.map((h) => h.url)).toEqual(["https://a/"]);
  });

  it("enqueue creates a pending delivery that is due immediately", async () => {
    const wh = await store.create("local", { event: "run.succeeded", url: "https://a/", secret: "s" });
    const run = await runStore.enqueue("local", "crawl", {});
    await store.enqueue("local", { webhookId: wh.id, runId: run.id });
    const due = await store.claimDue(new Date(), 10);
    expect(due).toHaveLength(1);
    expect(due[0]!.url).toBe("https://a/");
    expect(due[0]!.secret).toBe("s");
    expect(due[0]!.event).toBe("run.succeeded");
    expect(due[0]!.runId).toBe(run.id);
    expect(due[0]!.attempt).toBe(0);
  });

  it("claimDue excludes deliveries whose next_attempt_at is in the future", async () => {
    const wh = await store.create("local", { event: "run.succeeded", url: "https://a/", secret: "s" });
    const d = await store.enqueue("local", { webhookId: wh.id, runId: null });
    const future = new Date(Date.now() + 60_000);
    await store.reschedule(d.id, 1, future);
    expect(await store.claimDue(new Date(), 10)).toHaveLength(0);
    expect(await store.claimDue(new Date(Date.now() + 120_000), 10)).toHaveLength(1);
  });

  it("markDelivered records the response status and ends the lifecycle", async () => {
    const wh = await store.create("local", { event: "run.succeeded", url: "https://a/", secret: "s" });
    const d = await store.enqueue("local", { webhookId: wh.id, runId: null });
    await store.markDelivered(d.id, 200);
    const row = await store.getDelivery("local", d.id);
    expect(row!.status).toBe("delivered");
    expect(row!.responseStatus).toBe(200);
    expect(await store.claimDue(new Date(), 10)).toHaveLength(0);
  });

  it("markFailed ends the lifecycle without further retries", async () => {
    const wh = await store.create("local", { event: "run.succeeded", url: "https://a/", secret: "s" });
    const d = await store.enqueue("local", { webhookId: wh.id, runId: null });
    await store.markFailed(d.id, 500);
    const row = await store.getDelivery("local", d.id);
    expect(row!.status).toBe("failed");
    expect(await store.claimDue(new Date(Date.now() + 1e9), 10)).toHaveLength(0);
  });
});
