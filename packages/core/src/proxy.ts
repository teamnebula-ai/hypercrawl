export interface ProxyPoolOptions {
  failureThreshold?: number;
  resetMs?: number;
  now?: () => number;
}

interface State { failures: number; trippedAt: number | null; }

export class ProxyPool {
  private state = new Map<string, State>();
  private idx = 0;
  private readonly threshold: number;
  private readonly resetMs: number;
  private readonly now: () => number;

  constructor(private urls: string[], opts: ProxyPoolOptions = {}) {
    this.threshold = opts.failureThreshold ?? 3;
    this.resetMs = opts.resetMs ?? 60_000;
    this.now = opts.now ?? Date.now;
    for (const u of urls) this.state.set(u, { failures: 0, trippedAt: null });
  }

  next(): string | undefined {
    const n = this.urls.length;
    if (n === 0) return undefined;
    for (let i = 0; i < n; i++) {
      const url = this.urls[(this.idx + i) % n]!;
      const s = this.state.get(url)!;
      if (s.trippedAt !== null && this.now() - s.trippedAt < this.resetMs) continue;
      if (s.trippedAt !== null) { s.trippedAt = null; s.failures = 0; }
      this.idx = (this.idx + i + 1) % n;
      return url;
    }
    return undefined;
  }

  markFailure(url: string): void {
    const s = this.state.get(url);
    if (!s) return;
    s.failures += 1;
    if (s.failures >= this.threshold && s.trippedAt === null) s.trippedAt = this.now();
  }

  markSuccess(url: string): void {
    const s = this.state.get(url);
    if (!s) return;
    s.failures = 0;
    s.trippedAt = null;
  }
}
