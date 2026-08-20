/**
 * Run executor — the in-process worker that drains the claim queue. It claims a
 * queued run, dispatches it to the handler registered for its `kind`, lands the
 * handler's output in a fresh dataset, and marks the run terminal. Retry policy:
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
import type { DatasetStore } from "./datasets.js";
import type { RunRow } from "@hypercrawl/db";

export interface RunHandlerResult {
  /** Structured records to append to the run's dataset. */
  items: unknown[];
  /** Cost attributed to the run, surfaced in the ledger. */
  costUsd?: number;
  /** Override the dataset name (defaults to `${kind}-${runId}`). */
  datasetName?: string;
}

export type RunHandler = (
  input: unknown,
  ctx: { tenantId: string; runId: string }
) => Promise<RunHandlerResult>;

export interface RunExecutorOptions {
  runStore: RunStore;
  datasetStore: DatasetStore;
  /** Map of run kind → handler. A run whose kind has no handler is a failure. */
  handlers: Record<string, RunHandler>;
  /** Total attempts before a run is terminal (default 3 = initial + 2 retries). */
  maxAttempts?: number;
  /** Observability hook for a failed attempt (does not affect control flow). */
  onError?: (err: unknown, run: RunRow) => void;
  /**
   * Fired when a run reaches a terminal state — "run.succeeded" on completion,
   * "run.failed" once retries are exhausted. NOT fired on a requeue. This is the
   * seam the webhook fan-out hooks into; a throw here is swallowed so it can
   * never wedge the executor loop.
   */
  onFinish?: (event: "run.succeeded" | "run.failed", run: RunRow) => void | Promise<void>;
}

export class RunExecutor {
  private readonly runStore: RunStore;
  private readonly datasetStore: DatasetStore;
  private readonly handlers: Record<string, RunHandler>;
  private readonly maxAttempts: number;
  private readonly onError?: (err: unknown, run: RunRow) => void;
  private readonly onFinish?: (
    event: "run.succeeded" | "run.failed",
    run: RunRow
  ) => void | Promise<void>;

  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private looping = false;

  constructor(opts: RunExecutorOptions) {
    this.runStore = opts.runStore;
    this.datasetStore = opts.datasetStore;
    this.handlers = opts.handlers;
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.onError = opts.onError;
    this.onFinish = opts.onFinish;
  }

  /** Fire onFinish, swallowing any error so a bad hook can't wedge the loop. */
  private async emit(event: "run.succeeded" | "run.failed", run: RunRow): Promise<void> {
    if (!this.onFinish) return;
    try {
      await this.onFinish(event, run);
    } catch {
      /* a webhook-enqueue failure must not fail the run */
    }
  }

  /**
   * Claim and process at most one run. Returns "idle" when the queue is empty
   * (or every queued run is locked by a peer), "ran" when a run was processed —
   * whether it succeeded, was requeued, or was failed.
   */
  async runOnce(): Promise<"ran" | "idle"> {
    const run = await this.runStore.claimNext();
    if (!run) return "idle";
    try {
      const handler = this.handlers[run.kind];
      if (!handler) throw new Error(`no handler registered for run kind '${run.kind}'`);
      const result = await handler(run.input, { tenantId: run.tenantId, runId: run.id });
      const dataset = await this.datasetStore.create(run.tenantId, {
        name: result.datasetName ?? `${run.kind}-${run.id}`,
        runId: run.id,
      });
      if (result.items.length > 0) {
        await this.datasetStore.append(run.tenantId, dataset.id, result.items);
      }
      await this.runStore.complete(run.id, {
        datasetId: dataset.id,
        costUsd: result.costUsd,
      });
      await this.emit("run.succeeded", run);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (run.attempt >= this.maxAttempts) {
        await this.runStore.fail(run.id, message);
        this.onError?.(err, run);
        await this.emit("run.failed", run);
      } else {
        await this.runStore.requeue(run.id);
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
