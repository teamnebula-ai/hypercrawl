/**
 * Parsing helpers for CLI option values.
 */

/**
 * Parse a numeric CLI option value.
 *
 * Returns `undefined` when the flag was omitted OR given an empty value (`!raw`),
 * preserving the prior `values[x] ? Number(...) : undefined` truthiness. Otherwise
 * `Number()`-parses it and THROWS a clear usage error when the result is not a
 * finite number.
 *
 * Why throw rather than fall back: `Number("abc")` (a typo, a trailing unit like
 * "5m", or "Infinity") is NaN/Infinity, and a leaked NaN silently BREAKS the very
 * thing the flag controls — `usdSpent >= NaN` / `steps >= NaN` are always false so
 * a malformed `--max-usd` / `--max-steps` DISABLES the cost/step cap, and
 * `Math.max(1, NaN)` = NaN makes `--max-pages` pagination capture zero pages. A
 * budget silently disabled by a typo is worse than no budget, so a bad value must
 * fail loudly. Mirrors shared/config.ts's `pickNum` finiteness guard, but for a CLI
 * arg a non-finite value is a hard error, not a fall-back-to-default.
 */
export function numericOption(name: string, raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`${name} must be a number (got "${raw}")`);
  }
  return n;
}
