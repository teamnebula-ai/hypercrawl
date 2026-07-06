import { createHash } from "node:crypto";

/** Stable content fingerprint (sha256 hex) for detecting page changes across crawls. */
export function contentHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export type PageChange = "new" | "unchanged" | "changed";

/**
 * Classify a page's content hash against a prior crawl's `{ url: hash }` map. Returns
 * undefined when no prior map was supplied (i.e. change tracking is off).
 */
export function classifyChange(url: string, hash: string, previous?: Record<string, string>): PageChange | undefined {
  if (!previous) return undefined;
  if (!(url in previous)) return "new";
  return previous[url] === hash ? "unchanged" : "changed";
}

/** URLs present in the prior crawl but not seen this time. Empty when no prior map. */
export function removedUrls(previous: Record<string, string> | undefined, seen: Iterable<string>): string[] {
  if (!previous) return [];
  const now = new Set(seen);
  return Object.keys(previous).filter((u) => !now.has(u));
}

/**
 * Stable fingerprint (sha256 hex) of a structured-data payload — the data-intent
 * counterpart of contentHash. Canonical JSON: object keys sorted recursively so
 * key order never affects the hash; array order DOES (arrays are data, not sets);
 * `undefined` members drop (JSON semantics). Throws on input JSON cannot
 * represent (undefined, functions, circular refs) — callers only hash pages that
 * actually produced data.
 */
export function dataHash(data: unknown): string {
  const json = JSON.stringify(sortKeys(data));
  if (json === undefined) throw new Error("dataHash: value is not JSON-serializable");
  return createHash("sha256").update(json, "utf8").digest("hex");
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries.map(([k, v]) => [k, sortKeys(v)]));
  }
  return value;
}
