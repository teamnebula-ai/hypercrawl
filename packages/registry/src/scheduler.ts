/**
 * Scheduler — the tick that turns due cron schedules into queued runs. This is a
 * scheduler, not a polling cron in the sense the workspace rules prohibit: it
 * does not wake a machine to check whether work exists, it is the mechanism by
 * which scheduled work becomes runnable. Each due schedule enqueues one run of
 * its kind/input and is re-armed from its cron in the same tick.
 *
 * Injected stores + an explicit `now` in tick() keep the logic deterministic and
 * testable; start()/stop() run it on an interval in the hosted process.
 */

import type { ScheduleStore } from "./schedules.js";

export interface SchedulerOptions {
  scheduleStore: ScheduleStore;
}

export class Scheduler {
  private readonly scheduleStore: ScheduleStore;

  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;

  constructor(opts: SchedulerOptions) {
    this.scheduleStore = opts.scheduleStore;
  }

  /**
   * Fire every schedule due at `now`: enqueue a run and re-arm the schedule.
   * Returns how many runs were created.
   */
  async tick(now: Date = new Date()): Promise<number> {
    return this.scheduleStore.fireDue(now);
  }

  /** Start ticking every intervalMs. Idempotent. */
  start(intervalMs = 30_000): void {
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

  /** Stop ticking. Safe to call when not started. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
