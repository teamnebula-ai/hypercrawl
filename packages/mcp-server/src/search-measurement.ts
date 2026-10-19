/**
 * Safe, request-local diagnostics for REST search.
 *
 * The measurement deliberately contains only operation timings and provider
 * labels. It never records the query, tenant, URLs, headers, or provider
 * configuration, so it is safe to return alongside a generic HTTP error.
 */
export type SearchStage = "cache" | "provider" | "filter" | "capture" | "record";

export type SearchOutcome =
  | "results"
  | "empty"
  | "off_topic"
  | "blocked"
  | "transport_error"
  | "cooldown"
  | "unconfigured"
  | "untried";

export interface ProviderAttempt {
  provider: string;
  outcome: SearchOutcome;
  durationMs: number;
  rawCount?: number;
  acceptedCount?: number;
  purpose?: "topic_recovery";
}

export interface PublicHttpAttempt extends ProviderAttempt {
  route: "anonymous_primary" | "anonymous_html";
}

export function elapsedMilliseconds(start: number, end: number): number {
  return Math.round(Math.max(0, end - start) * 1000) / 1000;
}

export interface SearchDiagnostics {
  timings: {
    totalMs: number;
    cacheMs: number;
    providerMs: number;
    filterMs: number;
    captureMs: number;
    recordMs: number;
  };
  providerAttempts: ProviderAttempt[];
  publicHttpAttempts?: PublicHttpAttempt[];
}

export class SearchMeasurement {
  private readonly started: number;
  private readonly stages: Record<SearchStage, number> = {
    cache: 0,
    provider: 0,
    filter: 0,
    capture: 0,
    record: 0,
  };
  private readonly attempts: ProviderAttempt[] = [];
  private readonly publicAttempts: PublicHttpAttempt[] = [];

  constructor(private readonly now: () => number = () => performance.now()) {
    this.started = this.now();
  }

  async measure<T>(stage: SearchStage, run: () => Promise<T>): Promise<T> {
    const start = this.now();
    try {
      return await run();
    } finally {
      this.stages[stage] += this.now() - start;
    }
  }

  measureSync<T>(stage: SearchStage, run: () => T): T {
    const start = this.now();
    try {
      return run();
    } finally {
      this.stages[stage] += this.now() - start;
    }
  }

  attempt(
    provider: string,
    outcome: SearchOutcome,
    started?: number,
    rawCount?: number,
    acceptedCount?: number,
    purpose?: "topic_recovery",
  ): void {
    this.attempts.push({
      provider,
      outcome,
      ...(purpose ? { purpose } : {}),
      durationMs: started === undefined ? 0 : elapsedMilliseconds(started, this.now()),
      ...(rawCount !== undefined ? { rawCount } : {}),
      ...(acceptedCount !== undefined ? { acceptedCount } : {}),
    });
  }

  publicAttempt(attempt: PublicHttpAttempt): void {
    this.publicAttempts.push({ ...attempt });
  }

  snapshot(): SearchDiagnostics {
    return {
      timings: {
        totalMs: elapsedMilliseconds(this.started, this.now()),
        cacheMs: elapsedMilliseconds(0, this.stages.cache),
        providerMs: elapsedMilliseconds(0, this.stages.provider),
        filterMs: elapsedMilliseconds(0, this.stages.filter),
        captureMs: elapsedMilliseconds(0, this.stages.capture),
        recordMs: elapsedMilliseconds(0, this.stages.record),
      },
      providerAttempts: this.attempts.map((attempt) => ({ ...attempt })),
      ...(this.publicAttempts.length > 0 ? { publicHttpAttempts: this.publicAttempts.map(attempt => ({ ...attempt })) } : {}),
    };
  }
}

/** A provider failure with safe diagnostics for the REST HTTP boundary. */
export class SearchFailure extends Error {
  constructor(message: string, readonly diagnostics: SearchDiagnostics) {
    super(message);
    this.name = "SearchFailure";
  }
}
