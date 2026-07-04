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
