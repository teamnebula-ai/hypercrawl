/** Bounded async work gate used by expensive REST operations. */
export class AnalyzeCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnalyzeCapacityError";
  }
}

type Waiter = { grant: () => void; reject: (error: unknown) => void };

export class AsyncSemaphore {
  private active = 0;
  private readonly waiters: Waiter[] = [];

  constructor(
    private readonly limit: number,
    private readonly maxWaiters: number,
    private readonly queueTimeoutMs: number,
  ) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limiter limit must be positive");
    if (!Number.isSafeInteger(maxWaiters) || maxWaiters < 0) throw new RangeError("limiter queue must be nonnegative");
    if (!Number.isSafeInteger(queueTimeoutMs) || queueTimeoutMs < 1 || queueTimeoutMs > 2_147_483_647) {
      throw new RangeError("limiter timeout is invalid");
    }
  }

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw signal.reason ?? new Error("request aborted");
    await this.acquire(signal);
    try {
      // Cancellation can happen after grant() resolves but before this continuation runs.
      // Keep this check inside try/finally so the granted permit is always returned.
      signal?.throwIfAborted();
      return await task();
    } finally {
      this.release();
    }
  }

  private acquire(signal?: AbortSignal): Promise<void> {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    if (this.waiters.length >= this.maxWaiters) {
      return Promise.reject(new AnalyzeCapacityError("analyze capacity exhausted"));
    }
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter: Waiter = {
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          if (timer) clearTimeout(timer);
          resolve();
        },
        reject,
      };
      const onAbort = (): void => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        if (timer) clearTimeout(timer);
        reject(signal?.reason ?? new Error("request aborted"));
      };
      timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new AnalyzeCapacityError("analyze queue deadline exceeded"));
      }, this.queueTimeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) next.grant();
    else this.active -= 1;
  }
}
