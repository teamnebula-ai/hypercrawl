import type { RunRow } from "@hypercrawl/db";
import type { RunStore } from "./runs.js";
import { validateLease } from "./run-claim.js";
import { validateRunCost } from "./run-publication.js";

export interface RunHandlerResult { items: unknown[]; costUsd?: number; datasetName?: string }
export type RunHandler = (input: unknown, ctx: { tenantId: string; runId: string }) => Promise<RunHandlerResult>;
export class RunHandlerError extends Error {
  constructor(message: string, readonly costUsd: number) {
    super(message); this.name = "RunHandlerError"; validateRunCost(costUsd);
  }
}
export interface RunExecutorOptions {
  runStore: RunStore; handlers: Record<string, RunHandler>; maxAttempts?: number;
  leaseMs?: number; heartbeatMs?: number;
  onError?: (error: unknown, run: RunRow) => void | Promise<void>;
  onLoopError?: (error: unknown) => void | Promise<void>;
}

export class RunExecutor {
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private looping = false;
  private activeLoop?: Promise<void>;
  private readonly maxAttempts: number;
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;
  constructor(private readonly opts: RunExecutorOptions) {
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.leaseMs = opts.leaseMs ?? 30 * 60_000;
    this.heartbeatMs = opts.heartbeatMs ?? Math.max(1, Math.floor(this.leaseMs / 3));
    validateLease(this.leaseMs);
    if (!Number.isSafeInteger(this.maxAttempts) || this.maxAttempts <= 0) throw new Error("Run attempts must be a positive integer");
    if (!Number.isSafeInteger(this.heartbeatMs) || this.heartbeatMs <= 0 || this.heartbeatMs > 2_147_483_647 || this.heartbeatMs >= this.leaseMs) throw new Error("Heartbeat must be positive integer milliseconds no greater than 2147483647 and shorter than the lease");
  }
  private report(error: unknown, phase: string, run?: RunRow, claimedRunId = run?.id): void {
    const observer = run ? this.opts.onError : this.opts.onLoopError;
    try {
      if (observer) {
        const pending = run ? this.opts.onError!(error, run) : this.opts.onLoopError!(error);
        void Promise.resolve(pending).catch(() => console.error("[RunExecutor] error observer failed"));
        return;
      }
    } catch { console.error("[RunExecutor] error observer failed"); }
    // Default logs identify the operation without emitting crawl input or SQL parameters.
    console.error(`[RunExecutor] ${phase} failed${claimedRunId ? ` for run ${claimedRunId}` : ""}`);
  }
  async runOnce(): Promise<"ran" | "idle"> {
    const store = this.opts.runStore;
    const run = await store.claimNext(undefined, this.leaseMs);
    if (!run) return "idle";
    // Observers receive the row for diagnostics; claim identity stays private.
    const runId = run.id, claimToken = run.claimToken!, kind = run.kind;
    const tenantId = run.tenantId, attempt = run.attempt;
    let claimLost = false, renewing = false, handlerCompleted = false, costUsd = 0;
    let renewal = Promise.resolve();
    const heartbeat = setInterval(() => {
      if (renewing || claimLost) return;
      renewing = true;
      renewal = (async () => {
        try {
          if (!await store.renewClaim(runId, claimToken, undefined, this.leaseMs)) {
            claimLost = true; clearInterval(heartbeat);
          }
        } catch (error) { this.report(error, "heartbeat", run, runId); }
        finally { renewing = false; }
      })();
    }, this.heartbeatMs);
    heartbeat.unref?.();
    try {
      const handler = Object.hasOwn(this.opts.handlers, kind) ? this.opts.handlers[kind] : undefined;
      if (typeof handler !== "function") throw new Error(`No handler for run kind '${kind}'`);
      const result = await handler(run.input, { tenantId, runId });
      costUsd = result.costUsd ?? 0; validateRunCost(costUsd);
      handlerCompleted = true;
      clearInterval(heartbeat); await renewal;
      if (claimLost) throw new Error(`Run claim lost for '${kind}'`);
      await store.completeWithResults(runId, claimToken, {
        datasetName: result.datasetName ?? `${kind}-${runId}`, items: result.items, costUsd,
      });
    } catch (error) {
      clearInterval(heartbeat); await renewal;
      this.report(error, "attempt", run, runId);
      if (!claimLost) {
        const cost = handlerCompleted ? costUsd : error instanceof RunHandlerError ? error.costUsd : 0;
        // Database publication errors may include SQL parameters; keep them in
        // the internal observer, outside the tenant-visible failure message.
        const message = handlerCompleted ? "Run result publication failed" : error instanceof Error ? error.message : String(error);
        if (attempt >= this.maxAttempts) await store.fail(runId, claimToken, message, cost);
        else await store.requeue(runId, claimToken, cost);
      }
    } finally { clearInterval(heartbeat); }
    return "ran";
  }
  async drain(): Promise<number> {
    let count = 0;
    while (await this.runOnce() !== "idle") count++;
    return count;
  }
  start(intervalMs = 1000): void {
    if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs > 2_147_483_647) throw new Error("Run polling interval must be a positive integer no greater than 2147483647");
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      this.looping = true;
      try { while (this.running && await this.runOnce() !== "idle") {} }
      catch (error) { this.report(error, "queue poll"); }
      finally {
        this.looping = false;
        if (this.running) this.timer = setTimeout(launch, intervalMs);
      }
    };
    const launch = () => {
      if (!this.running || this.looping) return;
      this.activeLoop = loop();
    };
    launch();
  }
  stop(): void { this.running = false; if (this.timer) clearTimeout(this.timer); this.timer = undefined; }
  async stopAndWait(): Promise<void> { this.stop(); await this.activeLoop; }
}
