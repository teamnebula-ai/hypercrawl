/**
 * The acquisition waterfall: the full data-extraction strategy in one place.
 *
 * Layer 1 (API replay) is the cheap, browserless steady state — once we have a
 * learned data API for a domain, we replay it forever with no browser at all.
 * Layer 2 (hydration) recovers the structured payloads embedded in the rendered
 * HTML without any extra network calls. Layer 3 (markdown) is the always-available
 * floor. Layers 2 and 3 opportunistically LEARN the data API during their browser
 * pass so that subsequent acquisitions can short-circuit to Layer 1.
 *
 * All IO is injected so the whole waterfall is unit-testable with fakes — no real
 * browser launch and no real network. Every tier is guarded so one failing tier
 * falls through to the next instead of throwing out of acquireData.
 */

import { replayApi, type CapturedRequest } from "./api-replay.js";
import { extractEmbeddedData, type EmbeddedDataRecord } from "./hydration.js";
import { findDataResponse, type CapturedResponse } from "./network.js";
import { htmlToMarkdown } from "./markdown.js";
import { apiReplayCacheKey, type ResponseCache } from "./cache.js";

export interface AcquireDeps {
  /** Replay a stored API request. Defaults to replayApi from ./api-replay.js. */
  replay?: typeof replayApi;
  /** Fetch the browser-rendered HTML for a URL (the one mandatory IO). */
  fetchHtml: (url: string) => Promise<string>;
  /** Look up a learned API template for this host/path. */
  findApiTemplate?: (domain: string, urlPattern?: string) => { request: CapturedRequest } | null;
  /** Optional network-learning pass run during the browser tiers. */
  learnApi?: (url: string, needle: string) => Promise<CapturedRequest | null>;
  /** Persist a freshly learned API template. */
  storeApiTemplate?: (domain: string, urlPattern: string, req: CapturedRequest) => void;
  /** Fresh cookies supplied to replay (the stored template omits volatile auth). */
  cookies?: string;
  /** Optional cache for successful API-replay payloads. */
  responseCache?: ResponseCache;
  /** Caller-defined extraction shape. It forms part of the replay cache key. */
  extractionSchema?: unknown;
  /** Tenant or credential boundary. Prevents private replay payloads crossing callers. */
  cacheScope?: string;
}

export interface AcquireResult {
  source: "api-replay" | "hydration" | "markdown";
  data?: unknown;
  embedded?: EmbeddedDataRecord[];
  markdown?: string;
  learned?: boolean;
  cached?: boolean;
}

/** Derive {host (sans leading www.), pathname} from a URL; null when unparseable. */
function splitUrl(url: string): { host: string; path: string } | null {
  try {
    const u = new URL(url);
    return { host: u.hostname.replace(/^www\./, ""), path: u.pathname };
  } catch {
    return null;
  }
}

export async function acquireData(url: string, needle: string, deps: AcquireDeps): Promise<AcquireResult> {
  const replay = deps.replay ?? replayApi;
  const loc = splitUrl(url);

  // ── Layer 1: browserless API replay from a learned template ────────────────
  if (loc !== null && deps.findApiTemplate) {
    try {
      const found = deps.findApiTemplate(loc.host, loc.path);
      if (found) {
        const credentialedReplay = Boolean(
          deps.cookies ||
          Object.keys(found.request.headers).some((header) =>
            header.toLowerCase() === "cookie" || header.toLowerCase() === "authorization"
          )
        );
        const cacheKey = apiReplayCacheKey(url, {
          scope: deps.cacheScope ?? "",
          schema: deps.extractionSchema ?? null,
        });
        const cached = credentialedReplay ? null : deps.responseCache?.get(cacheKey);
        if (cached !== null && cached !== undefined) {
          try {
            return { source: "api-replay", data: JSON.parse(cached), cached: true };
          } catch {
            // A corrupt entry is ignored. The live replay below refreshes it.
          }
        }
        const res = await replay(found.request, { cookies: deps.cookies });
        if (res.ok && res.data !== null && res.data !== undefined) {
          try {
            if (!credentialedReplay) deps.responseCache?.set(cacheKey, JSON.stringify(res.data));
          } catch {
            // Non-serializable data still returns; it is simply not cached.
          }
          return { source: "api-replay", data: res.data };
        }
      }
    } catch {
      // Registry or replay failed — fall through to the browser tiers.
    }
  }

  // The browser tiers all share one HTML fetch.
  let html = "";
  try {
    html = await deps.fetchHtml(url);
  } catch {
    // Browser fetch failed — nothing left to inspect; return the empty floor.
    return { source: "markdown", markdown: "", embedded: [], learned: false };
  }

  // ── Layer 2: hydration (structured data embedded in the rendered HTML) ──────
  let embedded: EmbeddedDataRecord[] = [];
  try {
    embedded = extractEmbeddedData(html);
  } catch {
    embedded = [];
  }

  const hydrationHit =
    embedded.length > 0 &&
    (needle === "" || embedded.some((r) => safeStringify(r.data).includes(needle)));

  if (hydrationHit) {
    const learned = await maybeLearn(url, needle, loc, deps);
    return { source: "hydration", embedded, markdown: safeMarkdown(html), learned };
  }

  // ── Layer 3: markdown floor (always available) ─────────────────────────────
  const learned = await maybeLearn(url, needle, loc, deps);
  return { source: "markdown", markdown: safeMarkdown(html), embedded: [], learned };
}

/**
 * Run the optional learning pass: if learnApi yields a request, store it as a
 * template keyed by host/path. Guarded end-to-end so a learn/store failure never
 * breaks the tier it runs in. Returns whether a template was stored.
 */
async function maybeLearn(
  url: string,
  needle: string,
  loc: { host: string; path: string } | null,
  deps: AcquireDeps,
): Promise<boolean> {
  if (!deps.learnApi || loc === null) return false;
  try {
    const req = await deps.learnApi(url, needle);
    if (!req) return false;
    deps.storeApiTemplate?.(loc.host, loc.path, req);
    return true;
  } catch {
    return false;
  }
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function safeMarkdown(html: string): string {
  try {
    return htmlToMarkdown(html);
  } catch {
    return "";
  }
}

/**
 * Reconstruct the best CapturedRequest from a learning pass's recorded responses.
 * Uses findDataResponse to pick the response that actually carried `needle`, then
 * mirrors its url/method (headers default to {} — the responder doesn't preserve
 * request headers). Returns null when no captured response carried the data.
 */
export async function learnApiFromCaptured(
  captured: CapturedResponse[],
  needle: string,
): Promise<CapturedRequest | null> {
  const hit = findDataResponse(captured, needle);
  if (!hit) return null;
  return { url: hit.url, method: hit.method, headers: {} };
}
