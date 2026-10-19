export type RecoveryQueueStatus = "queued" | "in-flight" | "cooldown" | "saturated";

interface PendingRecovery {
  key: string;
  job: (signal: AbortSignal) => Promise<void>;
  group: string;
  retainedBytes: number;
}

export interface RecoveryQueueOptions {
  /** Fairness boundary, normally the tenant id. */
  group?: string;
  /** Bytes retained by the queued closure, normally the captured HTML size. */
  retainedBytes?: number;
}

/** Single-flight background queue for expensive extractor regeneration jobs. */
export class RecoveryQueue {
  private readonly active = new Set<string>();
  private readonly retryAfter = new Map<string, number>();
  private readonly pending: PendingRecovery[] = [];
  private readonly runningByGroup = new Map<string, number>();
  private running = 0;
  private pendingBytes = 0;

  constructor(
    private readonly cooldownMs = 60_000,
    private readonly now: () => number = Date.now,
    private readonly maxConcurrent = 2,
    private readonly maxQueued = 100,
    private readonly maxCooldownEntries = 1_000,
    private readonly maxActivePerGroup = 1,
    private readonly maxQueuedPerGroup = 10,
    private readonly maxQueuedBytes = 20_000_000,
    private readonly jobTimeoutMs = 120_000,
  ) {}

  schedule(
    key: string,
    job: (signal: AbortSignal) => Promise<void>,
    opts: RecoveryQueueOptions = {},
  ): RecoveryQueueStatus {
    if (this.active.has(key)) return "in-flight";
    const now = this.now();
    this.pruneCooldowns(now);
    if ((this.retryAfter.get(key) ?? 0) > now) return "cooldown";
    const group = opts.group ?? key.split("\n", 1)[0] ?? key;
    const retainedBytes = Math.max(0, opts.retainedBytes ?? 0);
    const queuedForGroup = this.pending.filter((item) => item.group === group).length;
    if (
      this.pending.length >= this.maxQueued ||
      queuedForGroup >= this.maxQueuedPerGroup ||
      this.pendingBytes + retainedBytes > this.maxQueuedBytes
    ) {
      return "saturated";
    }

    this.active.add(key);
    this.pending.push({ key, job, group, retainedBytes });
    this.pendingBytes += retainedBytes;
    this.drain();
    return "queued";
  }

  private drain(): void {
    while (this.running < this.maxConcurrent) {
      const index = this.pending.findIndex(
        (item) => (this.runningByGroup.get(item.group) ?? 0) < this.maxActivePerGroup,
      );
      if (index < 0) return;
      const [next] = this.pending.splice(index, 1);
      if (!next) return;
      this.pendingBytes -= next.retainedBytes;
      this.running += 1;
      this.runningByGroup.set(next.group, (this.runningByGroup.get(next.group) ?? 0) + 1);
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(new Error("recovery job deadline exceeded")),
        this.jobTimeoutMs,
      );
      timeout.unref?.();
      void Promise.resolve()
        // Keep the slot until the job settles. The deadline aborts cooperative
        // IO, but a buggy injected job cannot escape the concurrency bound by
        // ignoring its signal and losing a Promise.race.
        .then(() => next.job(controller.signal))
        .catch((error: unknown) => {
          console.error("hypercrawl_extract: background recovery failed (non-fatal)", error);
        })
        .finally(() => {
          clearTimeout(timeout);
          this.running -= 1;
          const groupRunning = (this.runningByGroup.get(next.group) ?? 1) - 1;
          if (groupRunning > 0) this.runningByGroup.set(next.group, groupRunning);
          else this.runningByGroup.delete(next.group);
          this.active.delete(next.key);
          if (this.cooldownMs > 0) {
            this.pruneCooldowns(this.now());
            if (this.retryAfter.size >= this.maxCooldownEntries) {
              const oldest = this.retryAfter.keys().next().value as string | undefined;
              if (oldest !== undefined) this.retryAfter.delete(oldest);
            }
            this.retryAfter.set(next.key, this.now() + this.cooldownMs);
          }
          this.drain();
        });
    }
  }

  private pruneCooldowns(now: number): void {
    for (const [key, retryAt] of this.retryAfter) {
      if (retryAt <= now) this.retryAfter.delete(key);
    }
  }
}
