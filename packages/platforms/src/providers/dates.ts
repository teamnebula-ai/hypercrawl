/**
 * Guarded epoch-seconds → ISO 8601. A raw `new Date(n * 1000).toISOString()`
 * THROWS `RangeError: Invalid time value` on an out-of-range number (a corrupt or
 * adversarial timestamp) — and because the mappers iterate items, one bad value
 * aborts the whole batch, breaking every provider's "a stale/blocked payload maps
 * to []" contract. This returns undefined instead, so a bad timestamp just drops
 * `createdAt` on that one record.
 */
export function isoFromEpochSec(n: unknown): string | undefined {
  if (typeof n !== "number" || !Number.isFinite(n)) return undefined;
  const d = new Date(n * 1000);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}
