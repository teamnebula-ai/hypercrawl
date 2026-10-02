/** Process-owned delivery queue; persistence fences each claimed outcome. */
import type { PendingDelivery, WebhookStore } from "./webhooks.js";
import { sign, nextAttemptAt } from "./webhook-delivery.js";
import { createPinnedDeliveryFetch, type DeliveryFetch } from "./webhook-transport.js";
import { resolveSafeWebhookUrl, type ResolvedWebhookTarget } from "./webhook-url-guard.js";

export interface WebhookWorkerOptions {
  store: Pick<WebhookStore, "claimDue" | "markDelivered" | "reschedule" | "markFailed">;
  fetch?: DeliveryFetch;
  batchSize?: number;
  concurrency?: number;
  timeoutMs?: number;
  resolve?: (url: string) => Promise<ResolvedWebhookTarget>;
  clock?: () => Date;
  onError?: (error: unknown) => void | Promise<void>;
}
export interface TickSummary { delivered: number; rescheduled: number; failed: number; claimLost: number }

export function buildPayload(delivery: PendingDelivery, now: Date): string {
  return JSON.stringify({ event: delivery.event, runId: delivery.runId, deliveryId: delivery.id,
    tenantId: delivery.tenantId, timestamp: now.toISOString() });
}

function interval(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647)
    throw new Error(`${name} must be a supported positive integer`);
}
async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    promise.then((value) => { signal.removeEventListener("abort", aborted); resolve(value); },
      (error) => { signal.removeEventListener("abort", aborted); reject(error); });
  });
}

export class WebhookWorker {
  private readonly fetch: DeliveryFetch;
  private readonly resolve: NonNullable<WebhookWorkerOptions["resolve"]>;
  private readonly onError: NonNullable<WebhookWorkerOptions["onError"]>;
  private readonly batchSize: number;
  private readonly concurrency: number;
  private readonly timeoutMs: number;
  private readonly store: WebhookWorkerOptions["store"];
  private readonly clock: WebhookWorkerOptions["clock"];
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;
  private activeTick: Promise<unknown> | undefined;
  private generation = 0;

  constructor(options: WebhookWorkerOptions) {
    this.store = options.store; this.clock = options.clock;
    this.fetch = options.fetch ?? createPinnedDeliveryFetch();
    this.resolve = options.resolve ?? resolveSafeWebhookUrl;
    this.onError = options.onError ?? (() => console.error("HyperCrawl webhook worker failed"));
    this.batchSize = options.batchSize ?? 50;
    this.concurrency = options.concurrency ?? 5;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    interval(this.batchSize, "webhook batch size"); interval(this.concurrency, "webhook concurrency");
    interval(this.timeoutMs, "webhook timeout");
  }

  private async report(error: unknown): Promise<void> {
    try { await this.onError(error); }
    catch { console.error("HyperCrawl webhook error reporter failed"); }
  }

  async tick(now?: Date): Promise<TickSummary> {
    if (now !== undefined && (!(now instanceof Date) || !Number.isFinite(now.getTime())))
      throw new Error("invalid webhook tick clock");
    const fixed = now === undefined ? undefined : new Date(now.getTime());
    const testClock = fixed ? () => fixed : this.clock;
    const clock = () => testClock?.();
    const generation = this.generation;
    const summary: TickSummary = { delivered: 0, rescheduled: 0, failed: 0, claimLost: 0 };
    let next = 0, empty = false, failed = false;
    const drain = async () => {
      while (!empty && !failed && generation === this.generation && next++ < this.batchSize) {
        let delivery: PendingDelivery | undefined;
        try { [delivery] = await this.store.claimDue(clock(), 1, Math.max(30_000, this.timeoutMs + 5_000)); }
        catch (error) { failed = true; throw error; }
        if (!delivery) { empty = true; return; }
        const body = buildPayload(delivery, clock() ?? new Date());
        let status: number | undefined;
        const operationErrors: unknown[] = [];
        try {
          const signal = AbortSignal.timeout(this.timeoutMs);
          const target = await abortable(this.resolve(delivery.url), signal);
          const fetched = this.fetch(delivery.url, { method: "POST", body, signal,
            headers: { "Content-Type": "application/json", "X-HyperCrawl-Signature": sign(body, delivery.secret),
              "X-HyperCrawl-Event": delivery.event }, redirect: "error", addresses: target.addresses });
          void fetched.then((response) => {
            if (signal.aborted) void Promise.resolve().then(() => response.body?.cancel())
              .catch((error) => this.report(error));
          }, () => {});
          const response = await abortable(fetched, signal);
          const responseStatus = response.status;
          if (Number.isInteger(responseStatus) && responseStatus >= 100 && responseStatus <= 599) status = responseStatus;
          else operationErrors.push(new Error("Unsupported webhook response status"));
          try { await abortable(response.body?.cancel() ?? Promise.resolve(), signal); } catch (error) { operationErrors.push(error); }
        } catch (error) { operationErrors.push(error); }
        try {
          if (status !== undefined && status >= 200 && status < 300) {
            if (await this.store.markDelivered(delivery.id, delivery.claimToken, status, clock())) summary.delivered++;
            else summary.claimLost++;
          } else {
            const attempt = delivery.attempt + 1;
            const retry = nextAttemptAt(attempt, clock() ?? new Date());
            const saved = retry ? await this.store.reschedule(delivery.id, delivery.claimToken, attempt, retry, status, clock())
              : await this.store.markFailed(delivery.id, delivery.claimToken, status, clock());
            if (!saved) summary.claimLost++;
            else if (retry) summary.rescheduled++;
            else summary.failed++;
          }
        } catch (error) {
          failed = true;
          throw new AggregateError([...operationErrors, error], "webhook transport and outcome persistence failed");
        }
        for (const error of operationErrors) await this.report(error);
      }
    };
    const results = await Promise.allSettled(Array.from({ length: Math.min(this.concurrency, this.batchSize) }, drain));
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === "rejected").map((result) => result.reason);
    if (errors.length) throw new AggregateError(errors, "webhook queue operations failed");
    return summary;
  }

  start(intervalMs = 15_000): void {
    if (this.timer) return;
    interval(intervalMs, "webhook interval");
    this.timer = setInterval(() => {
      if (this.ticking) return;
      this.ticking = true;
      this.activeTick = this.tick().catch((error) => this.report(error)).finally(() => { this.ticking = false; });
    }, intervalMs);
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; this.generation++; }
  async stopAndWait(): Promise<void> { this.stop(); await this.activeTick; }
}
