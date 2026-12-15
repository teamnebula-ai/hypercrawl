/**
 * Process-wide "run once per key" slots for tool calls (hypercrawl_act's idempotencyKey,
 * hypercrawl_apply's confirmed submit). The first call with a slot runs; a concurrent or
 * later call with the same slot gets the first call's outcome instead of running again.
 *
 *  - keepOnFailure (a committing call with no durable receipt of its own, such as a
 *    confirmed apply): once the call has started, the slot is kept even when it throws or
 *    returns isError, because the irreversible part may already have happened. A repeat
 *    gets an "in doubt" answer, never a second submit.
 *    The exception is a failure the call itself marks as coming before anything could take
 *    effect (RunOnceOptions.freeOnError, e.g. a quota refusal before the submit started):
 *    that frees the slot like any other failure, and a duplicate waiting on it gets the error.
 *  - Otherwise a failed call frees its slot, so a retry runs.
 *  - Unsettled (in-flight) slots are never evicted, by age or by the size bound.
 */
const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SETTLED = 1000;

type Outcome = { ok: true; value: unknown } | { ok: false; value: unknown } | { ok: false; error: unknown; free: boolean };
interface Slot {
  fingerprint: string;
  outcome: Promise<Outcome>;
  expires: number;
  settled: boolean;
}
const slots = new Map<string, Slot>();

/** Deterministic JSON (sorted keys, undefined dropped): the fingerprint of a call's arguments. */
export function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sweep(now: number): void {
  for (const [k, s] of slots) if (s.settled && s.expires <= now) slots.delete(k);
  if (slots.size < MAX_SETTLED) return;
  // Oldest settled first; an in-flight call keeps its slot whatever the count.
  for (const [k, s] of slots) {
    if (slots.size < MAX_SETTLED) break;
    if (s.settled) slots.delete(k);
  }
}

const isErrorResult = (v: unknown) => (v as { isError?: boolean } | undefined)?.isError === true;

/** A short description of a failed outcome, for the in-doubt answer. */
function describe(o: Outcome): string {
  if ("error" in o) return o.error instanceof Error ? o.error.message : String(o.error);
  const text = (o.value as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]?.text;
  return (text ?? "error").slice(0, 500);
}

export interface RunOnceOptions {
  keepOnFailure: boolean;
  /** Answer for a slot reused with different arguments. */
  mismatch: () => unknown;
  /** Answer for a repeat of a kept slot whose call failed (it may have taken effect). */
  inDoubt: (detail: string) => unknown;
  /**
   * Asked when the call throws, as it settles: true when the error is known to come before
   * anything took effect, which frees the slot even with keepOnFailure.
   */
  freeOnError?: (error: unknown) => boolean;
}

export async function runOnce(slot: string, fingerprint: string, run: () => Promise<unknown>, opts: RunOnceOptions): Promise<unknown> {
  const now = Date.now();
  sweep(now);
  const seen = slots.get(slot);
  if (seen) {
    if (seen.fingerprint !== fingerprint) return opts.mismatch();
    const o = await seen.outcome;
    if (o.ok) return o.value;
    if ("error" in o && o.free) throw o.error;
    if (opts.keepOnFailure) return opts.inDoubt(describe(o));
    if ("error" in o) throw o.error;
    return o.value;
  }
  let started: Promise<unknown>;
  try {
    started = run();
  } catch (error) {
    started = Promise.reject(error);
  }
  const entry: Slot = {
    fingerprint,
    expires: now + TTL_MS,
    settled: false,
    outcome: started.then(
      (value): Outcome => (isErrorResult(value) ? { ok: false, value } : { ok: true, value }),
      (error): Outcome => ({ ok: false, error, free: opts.freeOnError?.(error) === true }),
    ),
  };
  slots.set(slot, entry);
  const o = await entry.outcome;
  entry.settled = true;
  const free = !opts.keepOnFailure || ("error" in o && o.free);
  if (!o.ok && free && slots.get(slot) === entry) slots.delete(slot);
  if ("error" in o) throw o.error;
  return o.value;
}
