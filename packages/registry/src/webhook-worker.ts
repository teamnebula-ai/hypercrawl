/**
 * Webhook delivery worker — drains due deliveries. For each, it POSTs a JSON
 * payload signed with the webhook's secret (HMAC-SHA256, X-HyperCrawl-Signature),
 * marks it delivered on a 2xx, and otherwise advances it along the backoff
 * schedule (reschedule while attempts remain, then failed). fetch and the clock
 * are injected so the whole lifecycle is deterministic and offline in tests.
 */

import type { WebhookStore, PendingDelivery } from "./webhooks.js";
import { sign, nextAttemptAt } from "./webhook-delivery.js";
import { assertSafeWebhookUrl } from "./webhook-url-guard.js";

/** Minimal fetch shape — the real global fetch satisfies it. */
export interface DeliveryResponse {
  status: number;
  body?: { cancel(): Promise<void> } | null;
}

export type DeliveryFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }
) => Promise<DeliveryResponse>;

export interface WebhookWorkerOptions {
  store: WebhookStore;
  fetch: DeliveryFetch;
  /** Max due deliveries to process per tick (default 50). */
  batchSize?: number;
  /** Per-attempt network timeout in milliseconds (default 10 seconds). */
  timeoutMs?: number;
}

export interface TickSummary {
  delivered: number;
  rescheduled: number;
  failed: number;
}

/** The payload POSTed to a webhook. */
export function buildPayload(d: PendingDelivery, now: Date): string {
  return JSON.stringify({
    event: d.event,
    runId: d.runId,
    deliveryId: d.id,
    tenantId: d.tenantId,
    timestamp: now.toISOString(),
  });
}

export class WebhookWorker {
  private readonly store: WebhookStore;
  private readonly fetch: DeliveryFetch;
  private readonly batchSize: number;
  private readonly timeoutMs: number;

  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;

  constructor(opts: WebhookWorkerOptions) {
    this.store = opts.store;
    this.fetch = opts.fetch;
    this.batchSize = opts.batchSize ?? 50;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  /** Deliver every due webhook at `now`, advancing each along its lifecycle. */
  async tick(now: Date = new Date()): Promise<TickSummary> {
    const due = await this.store.claimDue(now, this.batchSize);
    const summary: TickSummary = { delivered: 0, rescheduled: 0, failed: 0 };
    for (const delivery of due) {
      const body = buildPayload(delivery, now);
      let status: number | undefined;
      try {
        // Re-validated at delivery time (not just at creation) since DNS can
        // rebind a hostname from a public address to an internal one between
        // when the webhook was registered and when it's actually delivered.
        await assertSafeWebhookUrl(delivery.url);
        const res = await this.fetch(delivery.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-HyperCrawl-Signature": sign(body, delivery.secret),
            "X-HyperCrawl-Event": delivery.event,
          },
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        status = res.status;
        // The delivery contract uses only the status. Cancel the stream so a
        // webhook endpoint cannot make the worker buffer an unbounded body.
        await res.body?.cancel().catch(() => {});
      } catch {
        status = undefined; // network error — treat as a failed attempt
      }

      if (status !== undefined && status >= 200 && status < 300) {
        await this.store.markDelivered(delivery.id, status);
        summary.delivered++;
        continue;
      }

      const attemptsMade = delivery.attempt + 1;
      const next = nextAttemptAt(attemptsMade, now);
      if (next) {
        await this.store.reschedule(delivery.id, attemptsMade, next, status);
        summary.rescheduled++;
      } else {
        await this.store.markFailed(delivery.id, status);
        summary.failed++;
      }
    }
    return summary;
  }

  /** Start delivering every intervalMs. Idempotent. */
  start(intervalMs = 15_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.ticking) return;
      this.ticking = true;
      void this.tick()
        .catch(() => {
          // A transient DB error must not kill the loop; the next tick retries.
        })
        .finally(() => {
          this.ticking = false;
        });
    }, intervalMs);
  }

  /** Stop delivering. Safe to call when not started. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
