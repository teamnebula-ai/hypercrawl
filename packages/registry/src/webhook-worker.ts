/**
 * Webhook delivery worker — drains due deliveries. For each, it POSTs a JSON
 * payload signed with the webhook's secret (HMAC-SHA256, X-HyperCrawl-Signature),
 * marks it delivered on a 2xx, and otherwise advances it along the backoff
 * schedule (reschedule while attempts remain, then failed). fetch and the clock
 * are injected so the whole lifecycle is deterministic and offline in tests.
 */

import type { WebhookStore, PendingDelivery } from "./webhooks.js";
import { sign, nextAttemptAt } from "./webhook-delivery.js";
import { Agent, fetch as undiciFetch } from "undici";
import {
  resolveSafeWebhookUrl,
  type ResolvedWebhookAddress,
  type ResolvedWebhookTarget,
} from "./webhook-url-guard.js";

/** Minimal fetch shape — the real global fetch satisfies it. */
export interface DeliveryResponse {
  status: number;
  body?: { cancel(): Promise<void> } | null;
}

export type DeliveryFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
    redirect: "error";
    addresses: ResolvedWebhookAddress[];
  },
) => Promise<DeliveryResponse>;

export interface WebhookWorkerOptions {
  store: WebhookStore;
  fetch: DeliveryFetch;
  /** Max due deliveries to process per tick (default 50). */
  batchSize?: number;
  /** Max deliveries processed at once (default 5). */
  concurrency?: number;
  /** Per-attempt network timeout in milliseconds (default 10 seconds). */
  timeoutMs?: number;
  /** Injectable resolver seam; production returns vetted addresses for pinning. */
  resolve?: (url: string) => Promise<ResolvedWebhookTarget>;
  /** Injectable wall clock for per-delivery claims and retry timestamps. */
  clock?: () => Date;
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
  private readonly concurrency: number;
  private readonly timeoutMs: number;
  private readonly resolve: (url: string) => Promise<ResolvedWebhookTarget>;
  private readonly clock: () => Date;

  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;

  constructor(opts: WebhookWorkerOptions) {
    this.store = opts.store;
    this.fetch = opts.fetch;
    this.batchSize = opts.batchSize ?? 50;
    this.concurrency = Math.max(
      1,
      Math.min(opts.concurrency ?? 5, this.batchSize),
    );
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.resolve = opts.resolve ?? resolveSafeWebhookUrl;
    this.clock = opts.clock ?? (() => new Date());
  }

  /** Deliver every due webhook at `now`, advancing each along its lifecycle. */
  async tick(now?: Date): Promise<TickSummary> {
    const summary: TickSummary = { delivered: 0, rescheduled: 0, failed: 0 };
    const claimClock = now ? () => now : this.clock;
    let nextSlot = 0;
    let queueEmpty = false;
    const processNext = async (): Promise<void> => {
      while (!queueEmpty) {
        const slot = nextSlot++;
        if (slot >= this.batchSize) return;
        // Lease only the row being sent. Leasing a whole serial batch would let
        // later rows expire behind slow endpoints and be reclaimed by a peer.
        // Read the clock for each claim so a slow earlier delivery cannot make a
        // later row's lease expire before its request starts.
        const attemptNow = claimClock();
        const [delivery] = await this.store.claimDue(attemptNow, 1);
        if (!delivery) {
          queueEmpty = true;
          return;
        }
        const body = buildPayload(delivery, attemptNow);
        let status: number | undefined;
        try {
          // Re-validated at delivery time (not just at creation) since DNS can
          // rebind a hostname from a public address to an internal one between
          // when the webhook was registered and when it's actually delivered.
          const signal = AbortSignal.timeout(this.timeoutMs);
          const target = await abortable(this.resolve(delivery.url), signal);
          const res = await this.fetch(delivery.url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-HyperCrawl-Signature": sign(body, delivery.secret),
              "X-HyperCrawl-Event": delivery.event,
            },
            body,
            signal,
            // Never follow a tenant-controlled redirect. The guard validated the
            // original destination, not the redirect target.
            redirect: "error",
            // The production transport pins socket DNS lookup to these vetted
            // addresses, closing the validate-then-resolve rebinding window.
            addresses: target.addresses,
          });
          status = res.status;
          // The delivery contract uses only the status. Cancel the stream so a
          // webhook endpoint cannot make the worker buffer an unbounded body.
          await res.body?.cancel().catch(() => {});
        } catch {
          status = undefined; // network error — treat as a failed attempt
        }

        if (status !== undefined && status >= 200 && status < 300) {
          await this.store.markDelivered(
            delivery.id,
            delivery.claimToken,
            status,
          );
          summary.delivered++;
          continue;
        }

        const attemptsMade = delivery.attempt + 1;
        const next = nextAttemptAt(attemptsMade, attemptNow);
        if (next) {
          await this.store.reschedule(
            delivery.id,
            delivery.claimToken,
            attemptsMade,
            next,
            status,
          );
          summary.rescheduled++;
        } else {
          await this.store.markFailed(delivery.id, delivery.claimToken, status);
          summary.failed++;
        }
      }
    };
    await Promise.all(
      Array.from({ length: this.concurrency }, () => processNext()),
    );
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

async function abortable<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

interface PinnedAgent {
  close(): Promise<void>;
}

type PinnedFetchImpl = (
  url: string,
  init: Record<string, unknown>,
) => Promise<DeliveryResponse>;

type PinnedAgentFactory = (target: ResolvedWebhookAddress) => PinnedAgent;

/** Build a transport that preserves hostname/SNI and tries only vetted addresses. */
export function createPinnedDeliveryFetch(
  fetchImpl: PinnedFetchImpl = undiciFetch as unknown as PinnedFetchImpl,
  createAgent: PinnedAgentFactory = (target) =>
    new Agent({
      connect: {
        lookup: (_hostname, _options, callback) => {
          callback(null, target.address, target.family);
        },
      },
    }),
): DeliveryFetch {
  return async (url, init) => {
    const { addresses, ...request } = init;
    if (addresses.length === 0)
      throw new Error("webhook delivery has no vetted address");
    let lastError: unknown;
    for (const target of addresses) {
      init.signal.throwIfAborted();
      const agent = createAgent(target);
      try {
        const response = await fetchImpl(url, {
          ...request,
          dispatcher: agent,
        });
        if (!response.body) {
          await agent.close();
          return { status: response.status, body: null };
        }
        return {
          status: response.status,
          body: {
            cancel: async () => {
              try {
                await response.body!.cancel();
              } finally {
                await agent.close();
              }
            },
          },
        };
      } catch (error) {
        await agent.close();
        lastError = error;
        if (init.signal.aborted) throw error;
      }
    }
    throw (
      lastError ?? new Error("webhook delivery failed for every vetted address")
    );
  };
}

/** Production transport with address fallback under the caller's one deadline. */
export const pinnedDeliveryFetch: DeliveryFetch = createPinnedDeliveryFetch();
