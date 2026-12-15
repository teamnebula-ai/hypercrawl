/**
 * The daily spend ledger seam. Every place the server pays for a model call
 * reports it here (ServerDeps.recordSpend), and the serving process points the
 * sink at the tenant's daily ledger (quota.ts spendSinkFor ->
 * hypercrawl.tenant_spend_daily). spend-ledger.test.ts drives each path below
 * with a fake model and fails if one does not reach the sink.
 *
 * Async runs (hypercrawl_run) are not here: their cost lands in runs.cost_usd,
 * which the daily cap already sums.
 */

export const MODEL_SPEND_PATHS = [
  /** The acquire ladder: paid rungs (agent, SoM, vision, specialist), incl. data-intent crawls. */
  "acquire",
  /** hypercrawl_agent, DOM and vision drivers. */
  "agent",
  /** hypercrawl_apply and REST POST /apply (the long-tail agent). */
  "apply",
  /** Template generation: hypercrawl_generate(_public) and acquire's learned extractors. */
  "toolgen",
  /** An injected SERP relevance judge that reports a cost. */
  "serp_judge",
] as const;
export type SpendPath = (typeof MODEL_SPEND_PATHS)[number];

export interface SpendEntry {
  path: SpendPath;
  usd: number;
  tenantId: string;
}

export type SpendSink = (entry: SpendEntry) => void | Promise<void>;

/** Report spend (no-op for zero, non-finite, or no sink). Never throws: accounting must not fail the call. */
export function ledgerSpend(sink: SpendSink | undefined, path: SpendPath, tenantId: string, usd: number | undefined): void {
  if (!sink || usd === undefined || !Number.isFinite(usd) || usd <= 0) return;
  try {
    const out = sink({ path, usd, tenantId });
    if (out && typeof (out as Promise<void>).catch === "function") {
      (out as Promise<void>).catch((error: unknown) => console.error(`hypercrawl: spend ledger write failed (${path})`, error));
    }
  } catch (error) {
    console.error(`hypercrawl: spend ledger write failed (${path})`, error);
  }
}
