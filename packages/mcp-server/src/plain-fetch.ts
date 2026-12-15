import { DEFAULT_USER_AGENT, egressFetch } from "@hypercrawl/core";
import type { FetchedDoc } from "@hypercrawl/core";

/** Largest page body read for the fetch-first path; a bigger page goes to the render path. */
export const PLAIN_FETCH_MAX_BYTES = 5 * 1024 * 1024;
/** Longest the plain GET may take before the crawl falls back to rendering. */
export const PLAIN_FETCH_TIMEOUT_MS = 10_000;

const ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5";

export interface PlainFetchOptions {
  /** Waited on before the request, so fetch-first obeys the same per-host spacing (and robots Crawl-delay) as every other rung. */
  throttle?: { wait: (url: string, opts?: { grantsGrace?: boolean }) => Promise<void> };
  /** The egress-policy-checked fetch. Defaults to core's egressFetch (public hosts only, pinned DNS, re-checked redirects). */
  fetchImpl?: typeof fetch;
  userAgent?: string;
  timeoutMs?: number;
  maxBytes?: number;
  /**
   * How long a fetched page is reused for the same URL (default {@link PLAIN_FETCH_REUSE_MS}; 0 = never).
   * Within one call sequence, `hypercrawl_crawl` then `hypercrawl_acquire` of one URL is one request, not two.
   */
  reuseMs?: number;
  now?: () => number;
}

/** A page fetched this recently is served again from memory instead of a second request. */
export const PLAIN_FETCH_REUSE_MS = 30_000;
/** Reused pages kept at once (a bound on memory: each is at most {@link PLAIN_FETCH_MAX_BYTES}). */
const REUSE_MAX_ENTRIES = 16;

function decode(bytes: Uint8Array, contentType: string | null): string {
  const declared = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType ?? "")?.[1];
  const sniffed = declared ?? /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(Buffer.from(bytes.subarray(0, 2048)).toString("latin1"))?.[1];
  try {
    return new TextDecoder(sniffed ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

/**
 * One plain GET for the fetch-first crawl path. It sends the same browser user agent the
 * render path uses, waits on the server throttle, runs under the egress policy, and is cut
 * off at the page deadline. An error status is returned, not thrown: the acceptance check
 * decides what to do with it.
 */
export function makePlainFetch(opts: PlainFetchOptions = {}): (url: string, o?: { deadlineAt?: number | null }) => Promise<FetchedDoc> {
  const fetchImpl = opts.fetchImpl ?? (egressFetch as typeof fetch);
  const maxBytes = opts.maxBytes ?? PLAIN_FETCH_MAX_BYTES;
  const reuseMs = opts.reuseMs ?? PLAIN_FETCH_REUSE_MS;
  const now = opts.now ?? Date.now;
  const recent = new Map<string, { at: number; doc: Promise<FetchedDoc> }>();
  const fetchOnce = async (url: string, o: { deadlineAt?: number | null } = {}): Promise<FetchedDoc> => {
    // This GET and a render of the same page that follows (a data call after a crawl) are one
    // visit, so the slot it takes offers the throttle's one same-URL grace.
    if (opts.throttle) await opts.throttle.wait(url, { grantsGrace: true });
    const budget = o.deadlineAt ? Math.max(1, o.deadlineAt - Date.now()) : Infinity;
    const signal = AbortSignal.timeout(Math.min(opts.timeoutMs ?? PLAIN_FETCH_TIMEOUT_MS, budget));
    const res = await fetchImpl(url, {
      redirect: "follow",
      signal,
      headers: { "user-agent": opts.userAgent ?? DEFAULT_USER_AGENT, accept: ACCEPT, "accept-language": "en-US,en;q=0.9" },
    });
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`plain fetch body exceeds the ${maxBytes} byte size cap`);
        }
        chunks.push(value);
      }
    }
    const bytes = Buffer.concat(chunks);
    const contentType = res.headers.get("content-type");
    return {
      html: decode(bytes, contentType),
      status: res.status,
      ...(contentType ? { contentType } : {}),
      ...(res.url ? { url: res.url } : {}),
    };
  };
  if (reuseMs <= 0) return fetchOnce;
  return (url, o = {}) => {
    const t = now();
    for (const [k, v] of recent) if (t - v.at > reuseMs) recent.delete(k);
    const hit = recent.get(url);
    if (hit) return hit.doc;
    const doc = fetchOnce(url, o);
    const entry = { at: t, doc };
    recent.set(url, entry);
    while (recent.size > REUSE_MAX_ENTRIES) recent.delete(recent.keys().next().value!);
    // The window runs from when the page arrived: a request held in the throttle (a robots
    // Crawl-delay can be 30 s) must not expire the moment it lands.
    void doc.then(() => {
      entry.at = now();
    }, () => {});
    // A failed request is not remembered: the next call tries again.
    doc.catch(() => {
      if (recent.get(url)?.doc === doc) recent.delete(url);
    });
    return doc;
  };
}
