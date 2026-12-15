/**
 * Dollars per request: metered proxy bytes priced at $/GB plus any model spend.
 * A GB is 10^9 bytes, as residential providers bill. Default $7/GB (the plan's
 * working number; no measured price exists yet, Wave 0 proxy-geo audit).
 */

export const DEFAULT_PROXY_USD_PER_GB = 7;
const BYTES_PER_GB = 1_000_000_000;

export interface PriceInput {
  proxyBytes?: number;
  modelUsd?: number;
}

export interface Price {
  proxyUsd: number;
  modelUsd: number;
  usd: number;
}

function nonNegative(name: string, n: number): number {
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a finite number >= 0 (got ${n})`);
  return n;
}

export function priceRequest(input: PriceInput, usdPerGb: number = DEFAULT_PROXY_USD_PER_GB): Price {
  const bytes = nonNegative("proxyBytes", input.proxyBytes ?? 0);
  const modelUsd = nonNegative("modelUsd", input.modelUsd ?? 0);
  const proxyUsd = (bytes / BYTES_PER_GB) * nonNegative("usdPerGb", usdPerGb);
  return { proxyUsd, modelUsd, usd: proxyUsd + modelUsd };
}
