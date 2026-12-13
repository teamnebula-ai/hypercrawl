/**
 * Value matching for the live corpus. Gold values are short facts written from the
 * captured page; comparisons are whitespace- and case-insensitive, and numeric
 * gold values (prices) also match the same number written differently
 * ("$1,299.00" == "1299").
 */

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "-", mdash: "-", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', hellip: "...", trade: "™", reg: "®", copy: "©" };

/** Decode HTML character references (named subset, decimal, hex); applied twice for double-encoded text. */
export function decodeEntities(s: string): string {
  const once = (t: string): string =>
    t.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, ref: string) => {
      if (ref[0] === "#") {
        const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
      }
      return NAMED[ref.toLowerCase()] ?? m;
    });
  return once(once(s));
}

export function normValue(s: string): string {
  return decodeEntities(s)
    .replace(/&#39;|&apos;|&#x27;|’|‘/g, "'")
    .replace(/&quot;|“|”/g, '"')
    .replace(/&nbsp;| /g, " ")
    .replace(/[–—]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** The number a price-like string denotes, or undefined when it is not one. */
export function numericValue(s: string): number | undefined {
  const t = s.replace(/[\s,]/g, "").replace(/^[^\d-]*([-]?\d+(?:\.\d+)?)[^\d]*$/, "$1");
  if (!/^-?\d+(?:\.\d+)?$/.test(t)) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

export function valuesMatch(gold: string, got: string): boolean {
  const g = normValue(gold);
  const v = normValue(got);
  if (!g || !v) return false;
  if (g === v) return true;
  const gn = numericValue(gold);
  const vn = numericValue(got);
  return gn !== undefined && vn !== undefined && Math.abs(gn - vn) < 0.005;
}

/** Does any string anywhere inside `data` contain `gold` (normalised), or equal it numerically? */
export function dataContains(data: unknown, gold: string, depth = 0): boolean {
  if (data === null || data === undefined || depth > 40) return false;
  if (typeof data === "string") return normValue(data).includes(normValue(gold)) || valuesMatch(gold, data);
  if (typeof data === "number") return valuesMatch(gold, String(data));
  if (Array.isArray(data)) return data.some((d) => dataContains(d, gold, depth + 1));
  if (typeof data === "object") return Object.values(data as Record<string, unknown>).some((d) => dataContains(d, gold, depth + 1));
  return false;
}
