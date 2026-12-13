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

import { isCacheSafeReplayRequest, isVolatileReplayHeader, replayApi, type CapturedRequest } from "./api-replay.js";
import { extractEmbeddedData, type EmbeddedDataRecord } from "./hydration.js";
import { findDataResponse, type CapturedResponse } from "./network.js";
import { htmlToMarkdown } from "./markdown.js";
import { apiReplayCacheKey, type ResponseCache } from "./cache.js";
import { containsNeedle, isEmptyData, normalizeForMatch, pathTemplateOf } from "./acquire.js";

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
  /** Environment read for HYPERCRAWL_DATA_RELEVANCE. Defaults to process.env. */
  env?: Record<string, string | undefined>;
}

export interface AcquireResult {
  source: "api-replay" | "hydration" | "markdown";
  data?: unknown;
  /** Every embedded record found on the page (diagnostic; may be boilerplate). */
  embedded?: EmbeddedDataRecord[];
  /**
   * The embedded records that actually carry the requested data (boilerplate
   * dropped, needle required when one was given). This is what a data intent
   * receives; set on a hydration hit.
   */
  relevant?: EmbeddedDataRecord[];
  markdown?: string;
  learned?: boolean;
  cached?: boolean;
  /**
   * A stored replay template existed for this URL but did not yield useful data
   * (error status, empty payload, missing needle): the template is stale and the
   * caller should demote it. The browser tiers still ran.
   */
  replayFailed?: boolean;
  /**
   * JSON/GraphQL traffic captured during this acquisition's browser pass, when the
   * caller recorded it. acquire() learns a replay template from it on success.
   */
  captured?: CapturedResponse[];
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
  const permissive = relevanceDisabled(deps.env);
  let replayFailed = false;

  // ── Layer 1: browserless API replay from a learned template ────────────────
  if (loc !== null && deps.findApiTemplate) {
    try {
      const found = deps.findApiTemplate(loc.host, loc.path);
      if (found) {
        const credentialedReplay = Boolean(deps.cookies || !isCacheSafeReplayRequest(found.request));
        const cacheKey = apiReplayCacheKey(url, {
          scope: deps.cacheScope ?? "",
          schema: {
            extraction: deps.extractionSchema ?? null,
            replay: found.request,
          },
        });
        const cached = credentialedReplay ? null : deps.responseCache?.get(cacheKey);
        if (cached !== null && cached !== undefined) {
          try {
            const data: unknown = JSON.parse(cached);
            if (permissive || isUsefulReplayPayload(data, needle)) {
              return { source: "api-replay", data, cached: true };
            }
          } catch {
            // A corrupt entry is ignored. The live replay below refreshes it.
          }
        }
        const res = await replay(found.request, { cookies: deps.cookies });
        const useful = permissive
          ? res.data !== null && res.data !== undefined
          : isUsefulReplayPayload(res.data, needle);
        if (res.ok && useful) {
          try {
            if (!credentialedReplay) deps.responseCache?.set(cacheKey, JSON.stringify(res.data));
          } catch {
            // Non-serializable data still returns; it is simply not cached.
          }
          return { source: "api-replay", data: res.data };
        }
        // A 200 carrying GraphQL errors, an empty payload, or data without the
        // needle is not a hit — fall through to the browser tiers.
        replayFailed = true;
      }
    } catch {
      // Registry or replay failed — fall through to the browser tiers.
    }
  }
  const stale = replayFailed ? { replayFailed: true } : {};

  // The browser tiers all share one HTML fetch.
  let html = "";
  try {
    html = await deps.fetchHtml(url);
  } catch {
    // Browser fetch failed — nothing left to inspect; return the empty floor.
    return { source: "markdown", markdown: "", embedded: [], learned: false, ...stale };
  }

  // ── Layer 2: hydration (structured data embedded in the rendered HTML) ──────
  let embedded: EmbeddedDataRecord[] = [];
  try {
    embedded = extractEmbeddedData(html);
  } catch {
    embedded = [];
  }

  // Only RELEVANT records count: boilerplate (breadcrumbs, site/org JSON-LD,
  // i18n/config blobs) on every page must not pass for the page's data.
  // HYPERCRAWL_DATA_RELEVANCE=0 restores the old any-record behaviour.
  const relevant = permissive
    ? embedded.filter((r) => needle === "" || containsNeedle(r.data, needle))
    : selectRelevantRecords(embedded, needle);

  if (relevant.length > 0) {
    const learned = await maybeLearn(url, needle, loc, deps);
    return { source: "hydration", embedded, relevant, markdown: safeMarkdown(html), learned, ...stale };
  }

  // ── Layer 3: markdown floor (always available) ─────────────────────────────
  const learned = await maybeLearn(url, needle, loc, deps);
  return { source: "markdown", markdown: safeMarkdown(html), embedded: [], learned, ...stale };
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

function safeMarkdown(html: string): string {
  try {
    return htmlToMarkdown(html);
  } catch {
    return "";
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Honest success checks: replay payload validity + embedded-record relevance
// ─────────────────────────────────────────────────────────────────────────────

/** `HYPERCRAWL_DATA_RELEVANCE=0` restores the old permissive data checks (one release). */
export function relevanceDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.HYPERCRAWL_DATA_RELEVANCE === "0";
}

/**
 * Is a replayed API payload actually data? A 200 can still carry a GraphQL
 * `{errors:[...]}` with no (or all-null) `data`, or an empty array/object —
 * those are failures. With a needle, it must appear (normalised) in the payload.
 */
export function isUsefulReplayPayload(data: unknown, needle = ""): boolean {
  if (isEmptyData(data)) return false;
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    const o = data as Record<string, unknown>;
    const hasErrors = Array.isArray(o.errors) ? o.errors.length > 0 : o.errors !== undefined && o.errors !== null;
    if (hasErrors) {
      // GraphQL: errors with no usable data is a failure; partial data is kept.
      if (!("data" in o) || isEmptyData(o.data)) return false;
    } else if ("data" in o && Object.keys(o).every((k) => k === "data" || k === "extensions")) {
      if (isEmptyData(o.data)) return false;
    }
  }
  // An empty result set wrapped in envelopes ({data:{search:{items:[],total:0}}})
  // carries no content anywhere: treat it as empty too. Requiring an empty array
  // keeps id-only or flag-only payloads (no list at all) out of this rule.
  if (hasEmptyArray(data) && contentLeaves(data, 1) === 0) return false;
  if (needle !== "" && !containsNeedle(data, needle)) return false;
  return true;
}

function hasEmptyArray(v: unknown, depth = 0): boolean {
  if (depth > 32 || v === null || typeof v !== "object") return false;
  if (Array.isArray(v)) return v.length === 0 || v.some((x) => hasEmptyArray(x, depth + 1));
  return Object.values(v as Record<string, unknown>).some((x) => hasEmptyArray(x, depth + 1));
}

/** Schema.org types that appear site-wide and never ARE the page's data. */
const BOILERPLATE_TYPES: ReadonlySet<string> = new Set(
  [
    "BreadcrumbList", "ListItem", "WebSite", "Organization", "Corporation", "NGO",
    "SiteNavigationElement", "SearchAction", "EntryPoint", "WPHeader", "WPFooter",
    "WPSideBar", "WPAdBlock", "WebPage", "WebPageElement", "ImageObject", "ContactPoint",
    "PostalAddress", "Brand", "ReadAction", "ViewAction", "Action", "CreativeWork",
    "SiteNavigation", "Thing",
  ].map((t) => t.toLowerCase()),
);

/** Schema.org types that are the page's substance. */
const SUBSTANTIVE_TYPES: ReadonlySet<string> = new Set(
  [
    "Product", "ProductGroup", "IndividualProduct", "Offer", "AggregateOffer", "Event",
    "MusicEvent", "SportsEvent", "BusinessEvent", "JobPosting", "Article", "NewsArticle",
    "BlogPosting", "TechArticle", "ScholarlyArticle", "Report", "Recipe", "Person",
    "Review", "AggregateRating", "Movie", "TVSeries", "TVEpisode", "Book", "Course",
    "FAQPage", "QAPage", "Question", "HowTo", "VideoObject", "SoftwareApplication",
    "MobileApplication", "Dataset", "Vehicle", "Car", "RealEstateListing", "Accommodation",
    "Hotel", "Restaurant", "LocalBusiness", "Store", "Place", "MenuItem", "Menu",
    "Trip", "Flight", "MusicRecording", "MusicAlbum", "PodcastEpisode", "Service",
    "ClaimReview", "DiscussionForumPosting", "SocialMediaPosting", "Game", "VideoGame",
  ].map((t) => t.toLowerCase()),
);

/** Keys of i18n / config / feature-flag / analytics / framework plumbing. */
const BOILERPLATE_KEY =
  /^(_?nexti18next|i18n\w*|_?i18nstore|intl|locales?|lang(uage)?s?|defaultlocale|messages|translations?|dictionary|config(uration)?|runtimeconfig|publicruntimeconfig|serverruntimeconfig|settings|env|environment|feature_?flags?|featuretoggles|flags|toggles|experiments?|abtests?|optimizely|analytics|tracking|tracker|gtm|ga|gtag|datalayer|segment|amplitude|mixpanel|telemetry|consent|cookies?|csrf\w*|nonce|buildid|assetprefix|isfallback|gssp|gsp|gip|appgip|customserver|scriptloader|nextexport|autoexport|dynamicids|isexperimentalcompile|rsc|__n_ssg|__n_ssp|__typename|seo|head|navigation|nav|header|footer|breadcrumbs?|layout|theme)$/i;

/** A string that is plumbing rather than content (URL, path, id, hash, locale, version...). */
function isPlumbingString(s: string): boolean {
  const t = s.trim();
  if (t.length < 2) return true;
  if (/^(https?:)?\/\//i.test(t) || /^\/[^\s]*$/.test(t) || /^[a-z]+:[^\s]+$/i.test(t)) return true;
  if (/^[0-9a-f-]{8,}$/i.test(t) || /^[A-Za-z0-9+/=_-]{24,}$/.test(t)) return true;
  if (/^[a-z]{2}([-_][a-z]{2,4})?$/i.test(t)) return true;
  if (/^v?\d+(\.\d+){1,3}([-+][\w.]+)?$/.test(t)) return true;
  if (/^(true|false|null|undefined)$/i.test(t)) return true;
  if (/^#[0-9a-f]{3,8}$/i.test(t) || (/^[A-Z0-9_]{3,}$/.test(t) && t.includes("_"))) return true;
  if (!/\p{L}|\d/u.test(t)) return true;
  return false;
}

/**
 * Count content leaves (non-plumbing strings, non-trivial numbers) in a value,
 * skipping keys that hold i18n/config/analytics/framework plumbing. Stops at `cap`.
 */
function contentLeaves(v: unknown, cap = 8, depth = 0): number {
  if (depth > 32 || v === null || v === undefined) return 0;
  if (typeof v === "string") return isPlumbingString(v) ? 0 : 1;
  if (typeof v === "number") return Number.isFinite(v) && v !== 0 && v !== 1 ? 1 : 0;
  if (typeof v !== "object") return 0;
  let n = 0;
  const entries = Array.isArray(v) ? v.map((x) => ["", x] as const) : Object.entries(v as Record<string, unknown>);
  for (const [k, x] of entries) {
    if (k !== "" && BOILERPLATE_KEY.test(k)) continue;
    n += contentLeaves(x, cap - n, depth + 1);
    if (n >= cap) return n;
  }
  return n;
}

function typesOf(node: Record<string, unknown>): string[] {
  const t = node["@type"];
  const list = Array.isArray(t) ? t : t === undefined ? [] : [t];
  return list.filter((x): x is string => typeof x === "string").map((x) => x.replace(/^.*[/#]/, "").toLowerCase());
}

const LD_META_KEYS = new Set(["@context", "@type", "@id", "url", "name", "logo", "image", "sameas", "potentialaction", "description"]);

/** Is one JSON-LD node the page's substance (and not site-wide boilerplate)? */
function isSubstantiveLdNode(node: Record<string, unknown>, depth = 0): boolean {
  if (depth > 6) return false;
  const types = typesOf(node);
  // Pages (WebPage/ItemPage/CollectionPage...) count only through a substantive mainEntity.
  const main = node.mainEntity ?? node.mainEntityOfPage;
  if (types.some((t) => t.endsWith("page") && !SUBSTANTIVE_TYPES.has(t))) {
    return ldNodes(main).some((m) => isSubstantiveLdNode(m, depth + 1));
  }
  if (types.includes("itemlist") || types.includes("offercatalog")) {
    const items = node.itemListElement;
    return Array.isArray(items) && items.length > 0 && contentLeaves(items, 3) >= 2;
  }
  if (types.length > 0 && types.every((t) => BOILERPLATE_TYPES.has(t))) return false;
  if (types.some((t) => SUBSTANTIVE_TYPES.has(t))) return true;
  // Unknown type: needs real fields beyond name/url/logo.
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) if (!LD_META_KEYS.has(k.toLowerCase())) rest[k] = v;
  return contentLeaves(rest, 3) >= 3;
}

/** Flatten a JSON-LD value (object, array, or `@graph` container) into its nodes. */
function ldNodes(v: unknown): Record<string, unknown>[] {
  if (Array.isArray(v)) return v.flatMap(ldNodes);
  if (v === null || typeof v !== "object") return [];
  const o = v as Record<string, unknown>;
  if (Array.isArray(o["@graph"])) return ldNodes(o["@graph"]);
  return [o];
}

/** The payload of a framework blob that carries the page's own data. */
function frameworkPayload(rec: EmbeddedDataRecord): unknown {
  const d = rec.data as Record<string, unknown> | null;
  if (rec.source === "__NEXT_DATA__" && d && typeof d === "object") {
    const props = d.props;
    if (props !== null && typeof props === "object") {
      return (props as Record<string, unknown>).pageProps ?? props;
    }
  }
  return rec.data;
}

/**
 * Reduce one embedded record to its relevant part, or null when it is boilerplate.
 * JSON-LD keeps only substantive nodes; framework/inline blobs must carry real
 * content once i18n/config/analytics keys are set aside. With a needle, the
 * record (or kept nodes) must contain it — and then a thin record is accepted,
 * since the needle is itself the evidence.
 */
export function relevantPartOf(rec: EmbeddedDataRecord, needle = ""): EmbeddedDataRecord | null {
  if (rec.source === "json-ld") {
    const kept = ldNodes(rec.data).filter((n) => isSubstantiveLdNode(n));
    const hits = needle === "" ? kept : kept.filter((n) => containsNeedle(n, needle));
    if (hits.length === 0) return null;
    return { source: rec.source, data: hits.length === 1 ? hits[0] : hits };
  }
  const payload = frameworkPayload(rec);
  if (needle !== "") {
    if (contentLeaves(payload, 1) === 0) return null;
    return containsNeedle(payload, needle) ? rec : null;
  }
  return contentLeaves(payload, 3) >= 3 ? rec : null;
}

/**
 * The embedded records that count toward a data intent: boilerplate dropped,
 * substantive content required, the (normalised) needle required when given.
 */
export function selectRelevantRecords(records: EmbeddedDataRecord[], needle = ""): EmbeddedDataRecord[] {
  const out: EmbeddedDataRecord[] = [];
  for (const r of records) {
    try {
      const part = relevantPartOf(r, needle);
      if (part) out.push(part);
    } catch {
      // A malformed record is simply not relevant.
    }
  }
  return out;
}

/** Request headers that carry no replay meaning (browser plumbing, transport, credentials). */
const NOISE_HEADERS = new Set([
  "accept-encoding", "accept-language", "cache-control", "connection", "content-length", "dnt",
  "host", "pragma", "priority", "te", "upgrade-insecure-requests", "user-agent", "referer", "origin",
  "keep-alive", "if-none-match", "if-modified-since",
]);

/**
 * The request headers that matter for a replay: content negotiation (accept,
 * content-type) and app-level `x-*` / GraphQL client headers. Browser plumbing
 * (sec-*, user-agent, encodings, HTTP/2 pseudo-headers) is dropped, and so is
 * anything credential-like — those are supplied fresh at replay.
 */
export function replayRelevantHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(headers ?? {})) {
    const key = rawKey.toLowerCase();
    if (key.startsWith(":") || key.startsWith("sec-") || NOISE_HEADERS.has(key)) continue;
    if (isVolatileReplayHeader(key)) continue;
    if (key === "accept" || key === "content-type" || key.startsWith("x-") || key.startsWith("apollo")) {
      out[key] = value;
    }
  }
  return out;
}

/** Distinctive text leaves of a value (for matching a captured body to returned data). */
function distinctiveLeaves(v: unknown, out: string[] = [], depth = 0): string[] {
  if (out.length >= 24 || depth > 16 || v === null || v === undefined) return out;
  if (typeof v === "string") {
    const t = normalizeForMatch(v);
    if (t.length >= 3 && !isPlumbingString(v)) out.push(t);
  } else if (typeof v === "number") {
    if (Number.isFinite(v) && Math.abs(v) >= 10) out.push(String(v));
  } else if (Array.isArray(v)) {
    for (const x of v) distinctiveLeaves(x, out, depth + 1);
  } else if (typeof v === "object") {
    for (const x of Object.values(v as Record<string, unknown>)) distinctiveLeaves(x, out, depth + 1);
  }
  return out;
}

/** Fraction of `data`'s distinctive leaves found in `body` (0 when data has none). */
function dataOverlap(body: unknown, leaves: string[]): number {
  if (leaves.length === 0) return 0;
  let text: string;
  try {
    text = normalizeForMatch(JSON.stringify(body) ?? "");
  } catch {
    return 0;
  }
  let hit = 0;
  for (const l of leaves) if (text.includes(l)) hit++;
  return hit / leaves.length;
}

/**
 * Reconstruct the best CapturedRequest from a learning pass's recorded responses.
 * With a needle, picks the response that carried it (findDataResponse). Otherwise,
 * when `opts.data` (the data a rung returned and the intent accepted) is given, the
 * response whose body best covers that data's distinctive values (≥ 50%) wins,
 * xhr/fetch first. The request mirrors method, body and the headers that matter
 * (replayRelevantHeaders). Returns null when no captured response carried the data.
 */
export async function learnApiFromCaptured(
  captured: CapturedResponse[],
  needle: string,
  opts: { data?: unknown } = {},
): Promise<CapturedRequest | null> {
  let hit: CapturedResponse | null = null;
  if (needle !== "" || opts.data === undefined) {
    hit = findDataResponse(captured, needle);
    if (hit && needle !== "" && !isUsefulReplayPayload(hit.body, needle)) hit = null;
  } else {
    const leaves = distinctiveLeaves(opts.data);
    let best = 0;
    let bestPrimary = false;
    for (const res of captured) {
      if (!isUsefulReplayPayload(res.body)) continue;
      const score = dataOverlap(res.body, leaves);
      const primary = res.resourceType === "xhr" || res.resourceType === "fetch";
      if (score < 0.5) continue;
      if (hit === null || (primary && !bestPrimary) || (primary === bestPrimary && score > best)) {
        hit = res;
        best = score;
        bestPrimary = primary;
      }
    }
  }
  if (!hit) return null;
  const req: CapturedRequest = { url: hit.url, method: hit.method, headers: replayRelevantHeaders(hit.requestHeaders) };
  if (hit.requestBody !== undefined && hit.method.toUpperCase() !== "GET") req.body = hit.requestBody;
  return req;
}

// ─────────────────────────────────────────────────────────────────────────────
// Path-template parameterization of a learned replay request
// ─────────────────────────────────────────────────────────────────────────────

/** The variable path segments of a URL (the ones pathTemplateOf turns into `:id`/`:slug`). */
export function variableSegments(url: string): string[] | null {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const segs = path.split("/").filter((x) => x !== "");
  const tmpl = pathTemplateOf(path).split("/").filter((x) => x !== "");
  if (segs.length !== tmpl.length) return null;
  const out: string[] = [];
  segs.forEach((seg, i) => {
    if (!tmpl[i]!.startsWith(":")) return;
    const bare = seg.replace(/\.[a-z0-9]{2,5}$/i, "");
    try {
      out.push(decodeURIComponent(bare));
    } catch {
      out.push(bare);
    }
  });
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replace whole-token occurrences of `value` (not inside a longer alphanumeric run). */
function replaceToken(text: string, value: string, placeholder: string): { text: string; n: number } {
  let n = 0;
  const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(value)}(?![A-Za-z0-9])`, "g");
  const out = text.replace(re, () => {
    n++;
    return placeholder;
  });
  return { text: out, n };
}

export interface ParameterizedReplay {
  /** The request with each page variable segment replaced by `{{p0}}`, `{{p1}}`... */
  request: CapturedRequest;
  /**
   * True when the request can be replayed for ANY page of the same path template:
   * the page had no variable segments, or every one of them was found (and bound)
   * in the API url/body. False means the request is tied to the page it was
   * learned on (e.g. a GraphQL body keyed by an internal id) — replaying it for a
   * sibling page would return the wrong record, so it must only be used on that
   * exact path.
   */
  generalizable: boolean;
}

/**
 * Turn a learned API request into a path-template replay: the page URL's variable
 * segments (ids, slugs, numbers) found in the API url or body become placeholders,
 * so the request learned on `/p/123` can be instantiated for `/p/456`.
 */
export function parameterizeReplay(pageUrl: string, req: CapturedRequest): ParameterizedReplay {
  const vars = variableSegments(pageUrl);
  if (vars === null) return { request: req, generalizable: false };
  let url = req.url;
  let body = req.body;
  let bound = 0;
  vars.forEach((v, i) => {
    if (v.length === 0) return;
    const ph = `{{p${i}}}`;
    let n = 0;
    const u = replaceToken(url, v, ph);
    url = u.text;
    n += u.n;
    const enc = encodeURIComponent(v);
    if (enc !== v) {
      const ue = replaceToken(url, enc, ph);
      url = ue.text;
      n += ue.n;
    }
    if (body !== undefined) {
      const b = replaceToken(body, v, ph);
      body = b.text;
      n += b.n;
    }
    if (n > 0) bound++;
  });
  const request: CapturedRequest = { url, method: req.method, headers: { ...req.headers } };
  if (body !== undefined) request.body = body;
  return { request, generalizable: bound === vars.length };
}

/**
 * Fill a parameterized replay request for a page URL. Returns null when the page
 * does not have the variable segments the template expects (different shape).
 */
export function instantiateReplay(pageUrl: string, tmpl: CapturedRequest): CapturedRequest | null {
  const vars = variableSegments(pageUrl);
  if (vars === null) return null;
  let missing = false;
  const fill = (s: string, enc: boolean): string =>
    s.replace(/\{\{p(\d+)\}\}/g, (_m, i: string) => {
      const v = vars[Number(i)];
      if (v === undefined) {
        missing = true;
        return "";
      }
      return enc ? encodeURIComponent(v) : v;
    });
  const out: CapturedRequest = { url: fill(tmpl.url, true), method: tmpl.method, headers: { ...tmpl.headers } };
  if (tmpl.body !== undefined) out.body = fill(tmpl.body, false);
  return missing ? null : out;
}
