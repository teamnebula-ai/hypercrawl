import { searchStateKey } from "./public-search-cache.js";

export const PROVIDER_COOLDOWN_MS = 30_000;
interface State { failures: number; until: number; probing: boolean; epoch: number }
export interface ProviderLease { finish(healthy?: boolean): void }

/** Per-server, tenant/provider/config health; never query-specific. */
export class SearchProviderRecovery {
  private readonly states = new Map<string, State>();
  constructor(private readonly now = () => performance.now(), private readonly maxEntries = 256) {}
  begin(tenant: string, provider: string, configuration: string): ProviderLease | undefined {
    const key = searchStateKey(tenant, "", provider, 0, configuration);
    let state = this.states.get(key);
    if (!state) {
      while (this.states.size >= this.maxEntries) {
        const oldest = this.states.keys().next().value;
        if (oldest === undefined) break;
        this.states.delete(oldest);
      }
      state = { failures: 0, until: 0, probing: false, epoch: 0 };
      this.states.set(key, state);
    }
    this.states.delete(key); this.states.set(key, state);
    if (state.probing || state.until > this.now()) return undefined;
    if (state.until > 0) { state.probing = true; state.epoch++; }
    const owned = state, epoch = state.epoch;
    let finished = false;
    return { finish: (healthy) => {
      if (finished) return;
      finished = true;
      if (this.states.get(key) !== owned || owned.epoch !== epoch) return;
      owned.probing = false;
      if (healthy === undefined) return;
      if (healthy) { owned.failures = 0; owned.until = 0; owned.epoch++; }
      else {
        owned.failures++;
        if (owned.failures >= 2) { owned.until = this.now() + PROVIDER_COOLDOWN_MS; owned.epoch++; }
      }
    }};
  }
}

/** Cancels the owned transport and also bounds injected seams that ignore cancellation. */
export async function searchAttempt<T>(ms: number, label: string, run: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal): Promise<T> {
  if (ms <= 0) throw new Error(`${label} search budget exhausted`);
  const controller = new AbortController();
  let rejectAbort: (error: unknown) => void = () => {};
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  const abort = () => { controller.abort(); rejectAbort(new Error(`${label} search attempt cancelled or timed out`)); };
  const timer = setTimeout(abort, Math.max(1, Math.floor(ms)));
  parent?.addEventListener("abort", abort, { once: true });
  try {
    parent?.throwIfAborted();
    return await Promise.race([run(controller.signal), aborted]);
  } finally { clearTimeout(timer); parent?.removeEventListener("abort", abort); }
}
