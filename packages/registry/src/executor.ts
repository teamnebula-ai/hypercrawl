/**
 * Run executor — the in-process worker that drains the claim queue. It claims a
 * queued run, dispatches it to the handler registered for its `kind`, lands the
 * handler's output in its run-scoped dataset, and marks the run terminal. Retry policy:
 * a throwing run is requeued while attempts remain (attempt < maxAttempts), and
 * terminally failed once they are exhausted — matching the spec's "retried at
 * most twice; a third failure is terminal" with the default maxAttempts = 3.
 *
 * The executor is generic over the stores and takes its crawl logic as injected
 * handlers, so it lives here (no dependency on the MCP server) and is exercised
 * against a real Postgres in tests without any crawl engine.
 *
 * SKIP LOCKED in RunStore.claimNext makes this correct for N concurrent
 * executors, including the single in-process one hypercrawl.service runs today.
 */

import type { RunStore } from "./runs.js";
import type { RunRow } from "@hypercrawl/db";

export interface RunHandlerResult {
  /** Structured records to append to the run's dataset. */
  items: unknown[];
  /** Cost attributed to the run, surfaced in the ledger. */
  costUsd?: number;
  /** Override the dataset name (defaults to `${kind}-${runId}`). */
  datasetName?: string;
}

/** A handler failure that still consumed billable acquisition resources. */
export class RunHandlerError extends Error {
  readonly costUsd: number;

  constructor(message: string, costUsd: number) {
    super(message);
    this.name = "RunHandlerError";
    if (!Number.isFinite(costUsd) || costUsd < 0) {
      throw new RangeError(
        "RunHandlerError costUsd must be a finite non-negative number",
      );
    }
    this.costUsd = costUsd;
  }
}

export type RunHandler = (
  input: unknown,
  ctx: { tenantId: string; runId: string },
) => Promise<RunHandlerResult>;

export interface RunExecutorOptions {
  runStore: RunStore;
  /** Map of run kind → handler. A run whose kind has no handler is a failure. */
  handlers: Record<string, RunHandler>;
  /** Total attempts before a run is terminal (default 3 = initial + 2 retries). */
  maxAttempts?: number;
  /** Claim lifetime. The executor renews it while the handler runs. */
  leaseMs?: number;
  /** Renewal cadence. Defaults to one third of the lease lifetime. */
  heartbeatMs?: number;
  /** Observability hook for a failed attempt (does not affect control flow). */
  onError?: (err: unknown, run: RunRow) => void;
}

export class RunExecutor {
  private readonly runStore: RunStore;
  private readonly handlers: Record<string, RunHandler>;
  private readonly maxAttempts: number;
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;
  private readonly onError?: (err: unknown, run: RunRow) => void;

  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private looping = false;

  constructor(opts: RunExecutorOptions) {
    this.runStore = opts.runStore;
    this.handlers = opts.handlers;
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.leaseMs = opts.leaseMs ?? 30 * 60_000;
    this.heartbeatMs =
      opts.heartbeatMs ?? Math.max(1_000, Math.floor(this.leaseMs / 3));
    this.onError = opts.onError;
  }

  /**
   * Claim and process at most one run. Returns "idle" when the queue is empty
   * (or every queued run is locked by a peer), "ran" when a run was processed —
   * whether it succeeded, was requeued, or was failed.
   */
  async runOnce(): Promise<"ran" | "idle"> {
    const run = await this.runStore.claimNext(new Date(), this.leaseMs);
    if (!run) return "idle";
    let claimLost = false;
    let handlerCompleted = false;
    let attemptCostUsd = 0;
    let renewal = Promise.resolve();
    const heartbeat = setInterval(() => {
      renewal = renewal.then(async () => {
        try {
          claimLost = !(await this.runStore.renewClaim(
            run.id,
            run.claimToken!,
            new Date(),
            this.leaseMs,
          ));
        } catch {
          // A database error leaves ownership unknown. The final persistence is
          // fenced by claimToken, so only an explicit false renewal proves that
          // another worker owns the run.
        }
      });
    }, this.heartbeatMs);
    heartbeat.unref?.();
    try {
      const handler = this.handlers[run.kind];
      if (!handler)
        throw new Error(`no handler registered for run kind '${run.kind}'`);
      const result = await handler(run.input, {
        tenantId: run.tenantId,
        runId: run.id,
      });
      attemptCostUsd = result.costUsd ?? 0;
      if (!Number.isFinite(attemptCostUsd) || attemptCostUsd < 0) {
        throw new RangeError(
          "run handler costUsd must be a finite non-negative number",
        );
      }
      handlerCompleted = true;
      clearInterval(heartbeat);
      await renewal;
      if (claimLost)
        throw new Error(`run claim lost while executing '${run.kind}'`);
      await this.runStore.completeWithResults(run.id, run.claimToken!, {
        datasetName: result.datasetName ?? `${run.kind}-${run.id}`,
        items: result.items,
        costUsd: result.costUsd,
      });
    } catch (err) {
      clearInterval(heartbeat);
      await renewal;
      const message = err instanceof Error ? err.message : String(err);
      const costUsd = handlerCompleted
        ? attemptCostUsd
        : err instanceof RunHandlerError
          ? err.costUsd
          : 0;
      if (run.attempt >= this.maxAttempts) {
        await this.runStore.fail(run.id, run.claimToken!, message, costUsd);
        this.onError?.(err, run);
      } else {
        await this.runStore.requeue(run.id, run.claimToken!, costUsd);
        this.onError?.(err, run);
      }
    }
    return "ran";
  }

  /** Process runs until the queue is idle. Returns how many runs were processed. */
  async drain(): Promise<number> {
    let count = 0;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      if ((await this.runOnce()) === "idle") return count;
      count++;
    }
  }

  /**
   * Start a background loop: drain the queue, then poll every intervalMs. Idempotent
   * (a second start is a no-op). Stop with stop().
   */
  start(intervalMs = 1000): void {
    if (this.running) return;
    this.running = true;
    const loop = async (): Promise<void> => {
      if (!this.running || this.looping) return;
      this.looping = true;
      try {
        await this.drain();
      } catch {
        // A transient DB error must not kill the loop; the next tick retries.
      } finally {
        this.looping = false;
        if (this.running) this.timer = setTimeout(loop, intervalMs);
      }
    };
    void loop();
  }

  /** Stop the background loop. Safe to call when not started. */
  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
