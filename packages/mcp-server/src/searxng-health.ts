import { createHash } from "node:crypto";
import { dataPathHealth, recordDataPathResult, type SubsystemHealth } from "@hypercrawl/core";

/** Canonical node identity, not a query URL or credential-bearing endpoint. */
export function searxngNodeUrl(base: string | undefined): string | undefined {
  if (!base) return undefined;
  try {
    const url = new URL(base);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return undefined;
    // Match provider.searchUrl's single trailing-slash removal. Collapsing
    // repeated path slashes could credit a different override endpoint.
    return url.toString().replace(/\/$/, "");
  } catch { return undefined; }
}

const observationName = (node: string) => `searxng:${createHash("sha256").update(node).digest("hex")}`;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Do not turn malformed JSON, dropped garbage rows, or an error into an honest empty answer. */
export function validSearxngResponse(body: string): boolean {
  try {
    const data: unknown = JSON.parse(body);
    if (!object(data) || !Array.isArray(data.results) || data.error) return false;
    if (data.unresponsive_engines !== undefined && (!Array.isArray(data.unresponsive_engines) ||
      !data.unresponsive_engines.every(row => Array.isArray(row) && typeof row[0] === "string"))) return false;
    return data.results.every(row => {
      if (!object(row) || typeof row.url !== "string" || typeof row.title !== "string" || !row.title.trim() ||
        (row.content !== undefined && typeof row.content !== "string")) return false;
      try {
        const url = new URL(row.url);
        return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
      } catch { return false; }
    });
  } catch { return false; }
}

/**
 * Record only REAL work against the configured node, before another provider can
 * answer. An MCP caller's different-node override, cache hit or coalesced waiter
 * is not evidence about that node. Details are fixed codes, never upstream text.
 */
export function recordSearxngAttempt(input: {
  configuredBaseUrl?: string;
  requestedBaseUrl?: string;
  body?: string;
  accepted?: boolean;
  now?: number;
}): void {
  const node = searxngNodeUrl(input.configuredBaseUrl);
  if (!node || node !== searxngNodeUrl(input.requestedBaseUrl)) return;
  let ok = false;
  let partial = false;
  let detail = "transport failure";
  if (input.body !== undefined) {
    if (!validSearxngResponse(input.body)) detail = "invalid JSON response or result rows";
    else {
      const data = JSON.parse(input.body) as { results: unknown[]; unresponsive_engines?: unknown[] };
      const unresponsive = Boolean(data.unresponsive_engines?.length);
      // Rows mean the node answered. Rejecting them as off-topic is a search
      // miss, not a dead node. accepted:false still fails an empty body, which
      // is how a block or challenge with no rows is recorded.
      const answered = !unresponsive || data.results.length > 0;
      const refusedEmpty = data.results.length === 0 && input.accepted === false;
      ok = answered && !refusedEmpty;
      partial = ok && unresponsive;
      detail = !ok ? (unresponsive ? "upstream unavailable" : "response rejected by search validation")
        : partial ? "some upstream engines unavailable" : "validated real search response";
    }
  }
  recordDataPathResult(observationName(node), ok, detail, input.now ?? Date.now(), { degraded: partial });
}

export function searxngUpstreamHealth(base: string | undefined, now: number = Date.now()): SubsystemHealth {
  if (!base) return { status: "unconfigured", detail: "no HYPERCRAWL_SEARXNG_URL configured" };
  const node = searxngNodeUrl(base);
  if (!node) return { status: "down", detail: "invalid configured SearXNG node URL" };
  const name = observationName(node);
  const health = dataPathHealth(name, { now });
  return { ...health, ...(health.detail ? { detail: health.detail.replaceAll(name, "configured SearXNG") } : {}) };
}
