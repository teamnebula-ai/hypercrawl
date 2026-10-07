export type SearchStage = "cache" | "provider" | "filter" | "capture" | "record";
export type SearchOutcome =
  | "results" | "empty" | "off_topic" | "blocked"
  | "transport_error" | "cooldown" | "unconfigured" | "untried";

export interface ProviderAttempt {
  provider: string;
  outcome: SearchOutcome;
  durationMs: number;
  rawCount?: number;
  acceptedCount?: number;
}

export function elapsedMilliseconds(start: number, end: number): number {
  return Math.round(Math.max(0, end - start) * 1000) / 1000;
}

/** Operation timings only; no query, tenant, URLs or configuration in diagnostics. */
export class SearchMeasurement {
  private readonly started: number;
  private readonly stages: Record<SearchStage, number> = {
    cache: 0, provider: 0, filter: 0, capture: 0, record: 0,
  };
  private readonly attempts: ProviderAttempt[] = [];

  constructor(private readonly now = () => performance.now()) {
    this.started = this.now();
  }

  async measure<T>(stage: SearchStage, run: () => Promise<T>): Promise<T> {
    const start = this.now();
    try { return await run(); }
    finally { this.stages[stage] += this.now() - start; }
  }

  measureSync<T>(stage: SearchStage, run: () => T): T {
    const start = this.now();
    try { return run(); }
    finally { this.stages[stage] += this.now() - start; }
  }

  attempt(provider: string, outcome: SearchOutcome, started?: number, rawCount?: number, acceptedCount?: number): void {
    this.attempts.push({
      provider, outcome,
      durationMs: started === undefined ? 0 : elapsedMilliseconds(started, this.now()),
      ...(rawCount !== undefined ? { rawCount } : {}),
      ...(acceptedCount !== undefined ? { acceptedCount } : {}),
    });
  }

  snapshot() {
    return {
      timings: {
        totalMs: elapsedMilliseconds(this.started, this.now()),
        cacheMs: elapsedMilliseconds(0, this.stages.cache),
        providerMs: elapsedMilliseconds(0, this.stages.provider),
        filterMs: elapsedMilliseconds(0, this.stages.filter),
        captureMs: elapsedMilliseconds(0, this.stages.capture),
        recordMs: elapsedMilliseconds(0, this.stages.record),
      },
      providerAttempts: this.attempts.map(attempt => ({ ...attempt })),
    };
  }
}

export class SearchFailure extends Error {
  constructor(message: string, readonly diagnostics: ReturnType<SearchMeasurement["snapshot"]>) {
    super(message);
    this.name = "SearchFailure";
  }
}
