/** Process-owned scheduler; atomic due firing belongs to ScheduleStore. */
import type { ScheduleStore } from "./schedules.js";

export interface SchedulerOptions {
  scheduleStore: Pick<ScheduleStore, "fireDue">;
  onError?: (error: unknown) => void | Promise<void>;
}

export class Scheduler {
  private readonly scheduleStore: SchedulerOptions["scheduleStore"];
  private readonly onError: NonNullable<SchedulerOptions["onError"]>;
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;

  constructor(options: SchedulerOptions) {
    this.scheduleStore = options.scheduleStore;
    this.onError = options.onError ?? ((error) => console.error("HyperCrawl scheduler tick failed", error));
  }

  async tick(now?: Date): Promise<number> { return this.scheduleStore.fireDue(now); }

  start(intervalMs = 30_000): void {
    if (this.timer) return;
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647)
      throw new Error("scheduler interval must be a supported positive integer");
    this.timer = setInterval(() => {
      if (this.ticking) return;
      this.ticking = true;
      void this.tick().catch(async (error) => {
        try { await this.onError(error); }
        catch (reportingError) {
          console.error("HyperCrawl scheduler error reporter failed",
            new AggregateError([error, reportingError], "scheduler tick and error reporter failed"));
        }
      }).finally(() => { this.ticking = false; });
    }, intervalMs);
  }

  /** Stops future ticks; an in-flight transaction may still finish. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
