export type RecoveryQueueStatus = "queued" | "in-flight" | "cooldown";

/** Single-flight background queue for expensive extractor regeneration jobs. */
export class RecoveryQueue {
  private readonly active = new Map<string, Promise<void>>();
  private readonly retryAfter = new Map<string, number>();

  constructor(
    private readonly cooldownMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  schedule(key: string, job: () => Promise<void>): RecoveryQueueStatus {
    if (this.active.has(key)) return "in-flight";
    if ((this.retryAfter.get(key) ?? 0) > this.now()) return "cooldown";

    const task = Promise.resolve()
      .then(job)
      .catch((error: unknown) => {
        console.error("hypercrawl_extract: background recovery failed (non-fatal)", error);
      })
      .finally(() => {
        this.active.delete(key);
        this.retryAfter.set(key, this.now() + this.cooldownMs);
      });
    this.active.set(key, task);
    return "queued";
  }
}
