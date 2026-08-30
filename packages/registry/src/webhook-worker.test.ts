/**
 * WebhookWorker tests — against an EPHEMERAL Postgres (testcontainers), with an
 * injected fetch and clock.
 *
 * Proves: a due delivery is POSTed with a signed body and marked delivered on
 * 2xx; a failure reschedules on the backoff schedule; and repeated failures
 * terminate the delivery once the schedule is exhausted.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { WebhookWorker } from "./webhook-worker.js";
import { WebhookStore } from "./webhooks.js";
import { sign } from "./webhook-delivery.js";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "./test-helpers.js";

const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let store: WebhookStore;
const publicDns = vi.fn().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);

interface Call {
  url: string;
  body: string;
  signature: string;
}

function fakeFetch(status: number, calls: Call[]) {
  return async (url: string, init: { headers: Record<string, string>; body: string }) => {
    calls.push({ url, body: init.body, signature: init.headers["X-HyperCrawl-Signature"]! });
    return { status };
  };
}

const T = new Date("2026-06-01T00:00:00Z");

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["local"]);
    store = new WebhookStore(env.db, publicDns);
  }, 180_000);

  beforeEach(async () => {
    await env.admin.query("DELETE FROM webhook_deliveries");
    await env.admin.query("DELETE FROM webhooks");
  });

  afterAll(async () => {
    await stopRegistryTestDb(env);
  });
}

describe.skipIf(!RUN)("WebhookWorker", () => {
  it("POSTs a signed body and marks the delivery delivered on 2xx", async () => {
    const wh = await store.create("local", {
      event: "run.succeeded",
      url: "https://hook.test/x",
      secret: "whsec_1",
    });
    await store.enqueue("local", { webhookId: wh.id, runId: null }, T);

    const calls: Call[] = [];
    const worker = new WebhookWorker({ store, fetch: fakeFetch(200, calls), resolve: publicDns });
    const summary = await worker.tick(T);

    expect(summary).toEqual({ delivered: 1, rescheduled: 0, failed: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://hook.test/x");
    // The signature must be HMAC-SHA256 of the exact body that was sent.
    expect(calls[0]!.signature).toBe(sign(calls[0]!.body, "whsec_1"));
    const payload = JSON.parse(calls[0]!.body);
    expect(payload.event).toBe("run.succeeded");
  });

  it("reschedules on the backoff schedule when the endpoint fails", async () => {
    const wh = await store.create("local", {
      event: "run.succeeded",
      url: "https://hook.test/x",
      secret: "s",
    });
    const d = await store.enqueue("local", { webhookId: wh.id, runId: null }, T);

    const worker = new WebhookWorker({ store, fetch: fakeFetch(500, []), resolve: publicDns });
    const summary = await worker.tick(T);

    expect(summary).toEqual({ delivered: 0, rescheduled: 1, failed: 0 });
    const row = await store.getDelivery("local", d.id);
    expect(row!.status).toBe("pending");
    expect(row!.attempt).toBe(1);
    expect(row!.nextAttemptAt.toISOString()).toBe("2026-06-01T00:01:00.000Z"); // +1m
    expect(row!.responseStatus).toBe(500);
  });

  it("terminates the delivery once the backoff schedule is exhausted", async () => {
    const wh = await store.create("local", {
      event: "run.succeeded",
      url: "https://hook.test/x",
      secret: "s",
    });
    const d = await store.enqueue("local", { webhookId: wh.id, runId: null }, T);
    // Fast-forward to the last scheduled attempt: 5 attempts already made, due now.
    await store.reschedule(d.id, 5, T);

    const worker = new WebhookWorker({ store, fetch: fakeFetch(500, []), resolve: publicDns });
    const summary = await worker.tick(T);

    expect(summary).toEqual({ delivered: 0, rescheduled: 0, failed: 1 });
    const row = await store.getDelivery("local", d.id);
    expect(row!.status).toBe("failed");
  });

  it("does nothing when no delivery is due", async () => {
    const worker = new WebhookWorker({ store, fetch: fakeFetch(200, []), resolve: publicDns });
    expect(await worker.tick(T)).toEqual({ delivered: 0, rescheduled: 0, failed: 0 });
  });
});

describe("WebhookWorker request limits", () => {
  it("sets a timeout, revalidates DNS, and discards the response body", async () => {
    const cancel = vi.fn();
    const fetch = vi.fn().mockResolvedValue({ status: 204, body: { cancel } });
    const resolve = vi.fn().mockResolvedValue([{ address: "93.184.216.34" }]);
    const store = {
      claimDue: vi.fn().mockResolvedValue([
        {
          id: "delivery-1",
          tenantId: "tenant-a",
          webhookId: "webhook-1",
          runId: "run-1",
          attempt: 0,
          event: "run.succeeded",
          url: "https://hooks.example.test/x",
          secret: "secret",
        },
      ]),
      markDelivered: vi.fn(),
    };

    const worker = new WebhookWorker({
      store: store as never,
      fetch,
      resolve,
      timeoutMs: 2_500,
    });
    await worker.tick(T);

    expect(resolve).toHaveBeenCalledWith("hooks.example.test", { all: true });
    expect(fetch).toHaveBeenCalledWith(
      "https://hooks.example.test/x",
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(cancel).toHaveBeenCalledOnce();
    expect(store.markDelivered).toHaveBeenCalledWith("delivery-1", 204);
  });
});
