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
import { textVerifiedEnabled, verifyNeedleInMainText } from "./verified-text.js";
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
  /**
   * Fetch first: the page as one plain HTTP GET, already judged acceptable by the caller
   * (status, content type, page class, body checks), or null when it is not or the GET failed.
   * The cheap rungs (hydration, structured data, verified text) run on it before any render;
   * the browser fetch below runs only when none of them wins. A throw is treated as null.
   */
  fetchPlain?: (url: string) => Promise<string | null>;
}

export interface AcquireResult {
  source: "api-replay" | "hydration" | "text-verified" | "markdown";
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
  /** Below 1 when the win is `text-verified` rather than structured data. */
  confidence?: number;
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
  /**
   * Which path produced the page the answer came from: `fetch` (a plain GET, no browser) or
   * `render` (the browser). Absent for an API replay.
   */
  served?: "fetch" | "render";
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

  const servedTag = (via: "fetch" | "render") => ({ served: via });

  // ── Fetch first: the cheap rungs on one plain GET of the page, before any render ──────
  if (deps.fetchPlain) {
    let plain: string | null = null;
    try {
      plain = await deps.fetchPlain(url);
    } catch {
      plain = null;
    }
    if (plain) {
      const hit = await cheapRungs(plain, url, needle, loc, deps, permissive);
      if (hit) return { ...hit, ...stale, served: "fetch" };
    }
  }

  // The browser tiers all share one HTML fetch.
  let html = "";
  try {
    html = await deps.fetchHtml(url);
  } catch {
    // Browser fetch failed — nothing left to inspect; return the empty floor.
    return { source: "markdown", markdown: "", embedded: [], learned: false, ...stale, ...servedTag("render") };
  }

  const cheap = await cheapRungs(html, url, needle, loc, deps, permissive);
  if (cheap) return { ...cheap, ...stale, ...servedTag("render") };

  // ── Layer 3: markdown floor (always available) ─────────────────────────────
  const learned = await maybeLearn(url, needle, loc, deps);
  return { source: "markdown", markdown: safeMarkdown(html), embedded: [], learned, ...stale, ...servedTag("render") };
}

/**
 * The structured rungs on one page's HTML: hydration / JSON-LD records that carry the
 * data (Layer 2), then the needle verified in the main text (Layer 2b, lower confidence).
 * Null when neither wins. Shared by the plain-fetched and the rendered page so both are
 * judged by the same rules.
 */
async function cheapRungs(
  html: string,
  url: string,
  needle: string,
  loc: { host: string; path: string } | null,
  deps: AcquireDeps,
  permissive: boolean,
): Promise<AcquireResult | null> {
  // ── Layer 2: hydration (structured data embedded in the HTML) ────────────────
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
    return { source: "hydration", embedded, relevant, markdown: safeMarkdown(html), learned };
  }

  // ── Layer 2b: verified text — the needle sits in the page's MAIN content ─────
  // Lower-confidence than structured data, so only after every structured rung missed.
  // HYPERCRAWL_DATA_TEXT_VERIFIED=0 turns it off.
  if (needle !== "" && textVerifiedEnabled(deps.env ?? process.env)) {
    let verdict: ReturnType<typeof verifyNeedleInMainText> | null = null;
    try {
      verdict = verifyNeedleInMainText(html, needle);
    } catch {
      verdict = null;
    }
    if (verdict?.ok) {
      const learned = await maybeLearn(url, needle, loc, deps);
      return {
        source: "text-verified",
        data: verdict.payload,
        confidence: verdict.payload.confidence,
        markdown: safeMarkdown(html),
        embedded: [],
        learned,
      };
    }
  }
  return null;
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
    let hits = needle === "" ? kept : kept.filter((n) => containsNeedle(n, needle));
    if (hits.length === 0 && needle !== "") hits = ldPageIdentityNodes(rec.data, needle);
    if (hits.length === 0) return null;
    return { source: rec.source, data: hits.length === 1 ? hits[0] : hits };
  }
  // Unnamed window.<x> state globals are only evidence when they carry the needle
  // in content, not in navigation / config / i18n plumbing.
  if (rec.source.startsWith("window.")) {
    return needle !== "" && needleInContent(rec.data, needle) ? rec : null;
  }
  const payload = frameworkPayload(rec);
  if (needle !== "") {
    if (contentLeaves(payload, 1) === 0) return null;
    return containsNeedle(payload, needle) ? rec : null;
  }
  return contentLeaves(payload, 3) >= 3 ? rec : null;
}

/** Keys whose subtree is site chrome, never page data (substring match). */
const CHROME_KEY = /nav|sidebar|menu|footer|header|breadcrumb|themeconfig|sitemap|toc$/i;

/** Does `needle` occur in a string leaf that is not under a boilerplate or site-chrome key? */
function needleInContent(v: unknown, needle: string, depth = 0): boolean {
  if (depth > 40 || v === null || v === undefined) return false;
  if (typeof v === "string") return containsNeedle(v, needle);
  if (typeof v === "number") return containsNeedle(String(v), needle);
  if (typeof v !== "object") return false;
  if (Array.isArray(v)) return v.some((x) => needleInContent(x, needle, depth + 1));
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (BOILERPLATE_KEY.test(k) || CHROME_KEY.test(k)) continue;
    if (needleInContent(x, needle, depth + 1)) return true;
  }
  return false;
}

/** Separators between a page title and a site name ("Title | Site", "Site - Title"). */
const TITLE_SEPARATOR = /^\s*[|\-\u2013\u2014\u00b7:@\u2022\u00bb]\s*\S/;

/** Is `value` the page title `needle`, alone or with a site name before/after a separator? */
function isTitleOf(value: unknown, needle: string): boolean {
  if (typeof value !== "string") return false;
  const v = normalizeForMatch(value);
  const n = normalizeForMatch(needle);
  if (!n || !v) return false;
  if (v === n) return true;
  if (v.startsWith(n)) return TITLE_SEPARATOR.test(v.slice(n.length));
  if (v.endsWith(n)) return TITLE_SEPARATOR.test([...v.slice(0, v.length - n.length)].reverse().join(""));
  return false;
}

const TITLE_KEYS = ["name", "headline", "alternativeHeadline", "title"];

/**
 * With a needle and no substantive node, a JSON-LD node can still be the page's
 * own record when it IDENTIFIES the page by that title: a WebPage-type node whose
 * name/headline is the needle (optionally with a site-name suffix), or the last
 * BreadcrumbList item (the current page) named by it. Site identity
 * (WebSite/Organization), ancestor breadcrumbs and partial titles never count.
 */
function ldPageIdentityNodes(data: unknown, needle: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const node of ldNodes(data)) {
    const types = typesOf(node);
    if (types.some((t) => t.endsWith("page")) && TITLE_KEYS.some((k) => isTitleOf(node[k], needle))) {
      out.push(node);
      continue;
    }
    if (types.includes("breadcrumblist") && Array.isArray(node.itemListElement)) {
      const items = (node.itemListElement as unknown[]).filter(
        (x): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x),
      );
      const pos = (x: Record<string, unknown>, i: number): number => (typeof x.position === "number" ? x.position : Number(x.position) || i + 1);
      const last = items.reduce<{ item: Record<string, unknown>; p: number } | null>((best, x, i) => {
        const p = pos(x, i);
        return best === null || p >= best.p ? { item: x, p } : best;
      }, null);
      const name = last ? last.item.name ?? (last.item.item as Record<string, unknown> | undefined)?.name : undefined;
      if (last && isTitleOf(name, needle)) out.push(last.item);
    }
  }
  return out;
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

/**
 * The template's segments when it fits `segs` (same depth, every literal equal),
 * else null. A resolved capability template (resolvePathTemplate's sibling
 * evidence) can mark a single-word segment `:slug` that pathTemplateOf keeps literal.
 */
function fittingTemplate(segs: string[], template: string | undefined): string[] | null {
  if (!template) return null;
  const t = template.split("/").filter((x) => x !== "");
  if (t.length !== segs.length) return null;
  for (let i = 0; i < t.length; i++) {
    if (t[i]!.startsWith(":")) continue;
    let seg = segs[i]!;
    try {
      seg = decodeURIComponent(seg);
    } catch {
      // keep the encoded form
    }
    if (t[i]!.toLowerCase() !== seg.toLowerCase()) return null;
  }
  return t;
}

/**
 * The variable path segments of a URL (the ones pathTemplateOf turns into `:id`/`:slug`).
 * `template`: the page's resolved capability template; used when it fits the path.
 */
export function variableSegments(url: string, template?: string): string[] | null {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const segs = path.split("/").filter((x) => x !== "");
  const tmpl = fittingTemplate(segs, template) ?? pathTemplateOf(path).split("/").filter((x) => x !== "");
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
export function parameterizeReplay(pageUrl: string, req: CapturedRequest, template?: string): ParameterizedReplay {
  const vars = variableSegments(pageUrl, template);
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
export function instantiateReplay(pageUrl: string, tmpl: CapturedRequest, template?: string): CapturedRequest | null {
  const vars = variableSegments(pageUrl, template);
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

// ─────────────────────────────────────────────────────────────────────────────
// Record identity: catch a learned artifact answering with the WRONG record
// ─────────────────────────────────────────────────────────────────────────────
//
// A stale replay (an endpoint that ignores the id, a cache keyed too coarsely) or
// an extractor whose selectors now hit a sibling widget can return a well-shaped,
// non-empty record for a DIFFERENT entity. With no needle, the intent check and
// the shape check both pass it. The defence: at learn time, record which of the
// record's identity fields agreed with the page's own identifiers (the path
// id/slug the template captured, query ids, canonical / og:url, JSON-LD ids,
// <title> / <h1>); on every reuse, those same relations must hold for the NEW
// page and the NEW record. Relations are learned, not guessed, so a record whose
// ids live in a different scheme than the URL never yields a false alarm — it
// simply has no relations and falls back to the existing checks.

/** Where a page identifier comes from. URL anchors need no render. */
export type IdentityAnchor =
  | { kind: "urlVar"; index: number }
  | { kind: "query"; name: string }
  | { kind: "canonicalVar"; index: number }
  | { kind: "ld"; key: string }
  | { kind: "title" }
  | { kind: "h1" };

/**
 * One learned agreement between a record field and a page identifier.
 *   exact — equal ids (case-insensitive; 31 == "31")
 *   token — the identifier appears as a whole token inside a URL-ish field
 *   fuzzy — the words of a name/title field and the identifier mostly coincide
 */
export interface IdentityRelation {
  field: string;
  anchor: IdentityAnchor;
  match: "exact" | "token" | "fuzzy";
}

/** The page's own identifiers. `html` fields are absent when no render was available. */
export interface PageIdentity {
  urlVars: string[];
  query: Record<string, string>;
  canonicalVars?: string[];
  ld?: Record<string, string[]>;
  title?: string;
  h1?: string[];
}

export interface IdentityVerdict {
  verdict: "match" | "mismatch" | "unknown";
  /** Relations that could be evaluated on this page + record. */
  checked: number;
  /** Fields whose relation failed (diagnostic). */
  failed: string[];
}

const LD_ID_KEYS = new Set(["@id", "sku", "productid", "mpn", "gtin", "gtin8", "gtin12", "gtin13", "gtin14", "isbn", "identifier", "url"]);
const LD_BOILERPLATE = new Set([
  "website", "organization", "breadcrumblist", "listitem", "searchaction", "imageobject", "webpage",
  "sitenavigationelement", "brand", "corporation", "localbusiness", "readaction", "entrypoint",
]);

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)));
}

function textOf(fragment: string): string {
  return decodeEntities(fragment.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return m ? decodeEntities(m[2] ?? m[3] ?? m[4] ?? "") : undefined;
}

function ldIdentity(html: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const add = (k: string, v: unknown): void => {
    if (typeof v !== "string" && typeof v !== "number") return;
    const s = String(v).trim();
    if (s.length < 2 || s.length > 300) return;
    (out[k] ??= []).push(s);
  };
  const visit = (node: unknown, depth: number): void => {
    if (depth > 4 || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const n of node.slice(0, 20)) visit(n, depth + 1);
      return;
    }
    const o = node as Record<string, unknown>;
    if (Array.isArray(o["@graph"])) visit(o["@graph"], depth + 1);
    const types = ([] as unknown[]).concat(o["@type"] ?? []).map((t) => String(t).toLowerCase());
    if (types.length > 0 && types.every((t) => LD_BOILERPLATE.has(t))) return;
    for (const [k, v] of Object.entries(o)) {
      const lk = k.toLowerCase();
      if (LD_ID_KEYS.has(lk)) add(lk, v);
      else if (lk === "name" || lk === "headline") add("name", v);
    }
  };
  const re = /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    try {
      visit(JSON.parse(m[1]!), 0);
    } catch {
      // malformed JSON-LD is ignored
    }
  }
  return out;
}

/**
 * The identifiers a page carries about itself: path variables and query values
 * (free, from the URL) and — when the page HTML is at hand — canonical / og:url
 * path variables, JSON-LD ids and names, <title> and <h1>.
 */
export function pageIdentity(url: string, html?: string | null, template?: string): PageIdentity {
  const urlVars = variableSegments(url, template) ?? [];
  const query: Record<string, string> = {};
  try {
    for (const [k, v] of new URL(url).searchParams) if (v.length >= 2 && v.length <= 200) query[k] = v;
  } catch {
    // unparseable URL: no query anchors
  }
  const id: PageIdentity = { urlVars, query };
  if (!html) return id;
  const head = html.length > 400_000 ? html.slice(0, 400_000) : html;
  let canonical: string | undefined;
  for (const m of head.matchAll(/<link\b[^>]*>/gi)) {
    if (/\brel\s*=\s*["']?canonical\b/i.test(m[0])) canonical = attr(m[0], "href");
    if (canonical) break;
  }
  if (!canonical) {
    for (const m of head.matchAll(/<meta\b[^>]*>/gi)) {
      if (/\bproperty\s*=\s*["']?og:url["']?/i.test(m[0])) canonical = attr(m[0], "content");
      if (canonical) break;
    }
  }
  if (canonical) {
    try {
      const vars = variableSegments(new URL(canonical, url).toString(), template);
      if (vars && vars.length > 0) id.canonicalVars = vars;
    } catch {
      // bad canonical: ignored
    }
  }
  const ld = ldIdentity(head);
  if (Object.keys(ld).length > 0) id.ld = ld;
  const t = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(head);
  if (t) {
    const title = textOf(t[1]!);
    if (title) id.title = title;
  }
  const h1 = [...head.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].map((m) => textOf(m[1]!)).filter(Boolean).slice(0, 5);
  if (h1.length > 0) id.h1 = h1;
  return id;
}

type FieldClass = "id" | "url" | "name";

function classifyKey(key: string): FieldClass | null {
  if (/^(url|uri|link|href|permalink|canonical(_?url)?|path|@id)$/i.test(key) || /[a-z](Url|URL|Uri|Link|Href|Path)$/.test(key) || /[_-](url|uri|link|href|path)$/i.test(key)) {
    return "url";
  }
  if (/^(id|_id|uuid|guid|sku|mpn|gtin\d*|isbn\d*|asin|slug|handle|identifier|code)$/i.test(key) || /[_-](id|slug|sku|uuid|code)$/i.test(key) || /[a-z](Id|ID|Slug|Sku|SKU|Uuid|Code)$/.test(key)) {
    return "id";
  }
  if (/^(name|title|headline|label)$/i.test(key) || /[_-](name|title|headline)$/i.test(key) || /[a-z](Name|Title|Headline)$/.test(key)) {
    return "name";
  }
  return null;
}

interface IdField {
  path: string;
  cls: FieldClass;
  value: string;
}

function scalar(v: unknown): string | null {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "string") {
    const s = v.trim();
    return s.length > 0 && s.length <= 300 ? s : null;
  }
  return null;
}

/**
 * The identity-bearing fields of ONE record: id / url / name-like keys, walking
 * nested objects (depth ≤ 4) but not into arrays of objects (those are child
 * records — reviews, variants — whose ids are not the page's). An array of
 * scalars (an extractor field's matches) contributes its first value. A top-level
 * array is a list, not a record: it has no identity.
 */
export function recordIdentityFields(data: unknown): IdField[] {
  const out: IdField[] = [];
  const walk = (v: unknown, prefix: string, depth: number): void => {
    if (depth > 4 || v === null || typeof v !== "object" || Array.isArray(v)) return;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const path = prefix ? `${prefix}.${k}` : k;
      if (x !== null && typeof x === "object" && !Array.isArray(x)) {
        walk(x, path, depth + 1);
        continue;
      }
      const cls = classifyKey(k);
      if (!cls) continue;
      const s = Array.isArray(x) ? (x.length > 0 ? scalar(x[0]) : null) : scalar(x);
      if (s !== null) out.push({ path, cls, value: s });
    }
  };
  walk(data, "", 0);
  return out;
}

function fieldValue(data: unknown, path: string): string | null {
  let cur: unknown = data;
  for (const k of path.split(".")) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) return null;
    cur = (cur as Record<string, unknown>)[k];
  }
  if (Array.isArray(cur)) return cur.length > 0 ? scalar(cur[0]) : null;
  return scalar(cur);
}

const STOPWORDS = new Set(["the", "and", "for", "with", "of", "a", "an", "in", "on", "to", "by", "at", "from"]);

function words(s: string): Set<string> {
  return new Set(
    s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
      .split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !STOPWORDS.has(w)),
  );
}

function exactEq(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (x === y) return true;
  const nx = Number(x);
  const ny = Number(y);
  return x !== "" && y !== "" && Number.isFinite(nx) && Number.isFinite(ny) && nx === ny;
}

function stripUrl(s: string): string {
  return s.trim().toLowerCase().replace(/#.*$/, "").replace(/\/+$/, "");
}

function tokenIn(hay: string, token: string): boolean {
  if (token.length < 2) return false;
  return new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(token)}(?![A-Za-z0-9])`, "i").test(hay);
}

/** Words of a name and an identifier mostly coincide (≥ 80% of the smaller side, ≥ 2 words unless both are one word). */
function fuzzyEq(a: string, b: string): boolean {
  const A = words(a);
  const B = words(b);
  if (A.size === 0 || B.size === 0) return false;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  const min = Math.min(A.size, B.size);
  if (inter < Math.min(2, min)) return false;
  return inter / min >= 0.8;
}

/** All values an anchor takes on a page (empty when the page lacks it). */
function anchorValues(page: PageIdentity, a: IdentityAnchor): string[] {
  switch (a.kind) {
    case "urlVar": {
      const v = page.urlVars[a.index];
      return v !== undefined ? [v] : [];
    }
    case "query": {
      const v = page.query[a.name];
      return v !== undefined ? [v] : [];
    }
    case "canonicalVar": {
      const v = page.canonicalVars?.[a.index];
      return v !== undefined ? [v] : [];
    }
    case "ld":
      return page.ld?.[a.key] ?? [];
    case "title":
      return page.title ? [page.title] : [];
    case "h1":
      return page.h1 ?? [];
  }
}

/** True when the anchor reads only the URL (no render needed). */
export function isUrlAnchor(a: IdentityAnchor): boolean {
  return a.kind === "urlVar" || a.kind === "query";
}

/** Is an identifier distinctive enough to anchor a relation (not "1", not "en")? */
function distinctive(v: string): boolean {
  return /\d/.test(v) ? v.replace(/\D/g, "").length >= 2 || v.length >= 4 : v.length >= 3;
}

function relationHolds(match: IdentityRelation["match"], value: string, anchors: string[]): boolean {
  return anchors.some((av) => {
    if (match === "exact") return exactEq(value, av) || stripUrl(value) === stripUrl(av);
    if (match === "token") return tokenIn(value, av) || tokenIn(value, encodeURIComponent(av));
    return fuzzyEq(value, av.replace(/[-_+]+/g, " "));
  });
}

function candidateAnchors(page: PageIdentity, opts: { skipH1?: boolean }): Array<{ anchor: IdentityAnchor; values: string[]; nameLike: boolean; idLike: boolean }> {
  const out: Array<{ anchor: IdentityAnchor; values: string[]; nameLike: boolean; idLike: boolean }> = [];
  const isSlug = (v: string) => /[a-z]/i.test(v) && /[-_+ ]/.test(v);
  page.urlVars.forEach((v, index) => {
    if (distinctive(v)) out.push({ anchor: { kind: "urlVar", index }, values: [v], idLike: true, nameLike: isSlug(v) });
  });
  for (const [name, v] of Object.entries(page.query)) {
    if (distinctive(v)) out.push({ anchor: { kind: "query", name }, values: [v], idLike: true, nameLike: isSlug(v) });
  }
  page.canonicalVars?.forEach((v, index) => {
    if (distinctive(v)) out.push({ anchor: { kind: "canonicalVar", index }, values: [v], idLike: true, nameLike: isSlug(v) });
  });
  for (const [key, values] of Object.entries(page.ld ?? {})) {
    const vals = values.filter(distinctive);
    if (vals.length === 0) continue;
    out.push({ anchor: { kind: "ld", key }, values: vals, idLike: key !== "name", nameLike: key === "name" });
  }
  if (page.title) out.push({ anchor: { kind: "title" }, values: [page.title], idLike: false, nameLike: true });
  if (page.h1 && !opts.skipH1) out.push({ anchor: { kind: "h1" }, values: page.h1, idLike: false, nameLike: true });
  return out;
}

/**
 * Learn the identity relations that hold between a page and the record a
 * learned artifact returned on it. `skipH1` for extractors: an extractor reads
 * the same DOM, so "its title equals some <h1>" is no independent evidence.
 */
export function learnIdentity(
  url: string,
  html: string | null | undefined,
  data: unknown,
  opts: { skipH1?: boolean; template?: string } = {},
): IdentityRelation[] {
  const fields = recordIdentityFields(data);
  if (fields.length === 0) return [];
  const anchors = candidateAnchors(pageIdentity(url, html, opts.template), opts);
  const out: IdentityRelation[] = [];
  const seen = new Set<string>();
  for (const f of fields) {
    for (const a of anchors) {
      let match: IdentityRelation["match"] | null = null;
      if (a.idLike && (f.cls === "id" || f.cls === "url") && relationHolds("exact", f.value, a.values)) match = "exact";
      else if (a.idLike && f.cls === "url" && a.anchor.kind !== "ld" && relationHolds("token", f.value, a.values)) match = "token";
      else if (a.nameLike && (f.cls === "name" || f.cls === "id") && relationHolds("fuzzy", f.value, a.values)) match = "fuzzy";
      if (!match) continue;
      const key = JSON.stringify([f.path, a.anchor]);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ field: f.path, anchor: a.anchor, match });
    }
  }
  return out.slice(0, 24);
}

/**
 * Should a replay pay for a render to check identity? Only when no relation can
 * be checked from the URL alone AND a STRONG one (an exact id: canonical path id,
 * JSON-LD sku/@id) needs the HTML. Name-vs-title (fuzzy) relations alone never
 * justify a render on the browserless replay path — such records fall back to the
 * existing shape/intent checks, keeping learned replays browserless.
 */
export function identityNeedsHtml(relations: readonly IdentityRelation[]): boolean {
  if (relations.length === 0 || relations.some((r) => isUrlAnchor(r.anchor))) return false;
  return relations.some((r) => r.match !== "fuzzy");
}

/** Parse stored relations defensively (artifacts round-trip through JSON / a DB). */
export function parseIdentityRelations(v: unknown): IdentityRelation[] {
  if (!Array.isArray(v)) return [];
  const kinds = new Set(["urlVar", "query", "canonicalVar", "ld", "title", "h1"]);
  return v.filter((r): r is IdentityRelation => {
    if (r === null || typeof r !== "object") return false;
    const x = r as Partial<IdentityRelation>;
    return typeof x.field === "string" && (x.match === "exact" || x.match === "token" || x.match === "fuzzy") &&
      x.anchor !== null && typeof x.anchor === "object" && kinds.has((x.anchor as { kind?: string }).kind ?? "");
  });
}

/**
 * Check a record returned on `url` against the relations learned for its
 * artifact. A relation whose page identifier or record field is absent is
 * skipped. Exact/token relations dominate: if any was checked, all must hold.
 * Otherwise fuzzy relations decide by majority (more than half failing is a
 * mismatch). Nothing checkable → `unknown` (the existing checks stand).
 */
export function checkIdentity(
  relations: readonly IdentityRelation[],
  url: string,
  html: string | null | undefined,
  data: unknown,
  opts: { template?: string } = {},
): IdentityVerdict {
  if (relations.length === 0) return { verdict: "unknown", checked: 0, failed: [] };
  const page = pageIdentity(url, html, opts.template);
  let strongChecked = 0, strongFailed = 0, fuzzyChecked = 0, fuzzyFailed = 0;
  const failed: string[] = [];
  for (const r of relations) {
    const anchors = anchorValues(page, r.anchor);
    const value = fieldValue(data, r.field);
    if (anchors.length === 0 || value === null) continue;
    const ok = relationHolds(r.match, value, anchors);
    if (r.match === "fuzzy") {
      fuzzyChecked++;
      if (!ok) fuzzyFailed++;
    } else {
      strongChecked++;
      if (!ok) strongFailed++;
    }
    if (!ok) failed.push(r.field);
  }
  const checked = strongChecked + fuzzyChecked;
  if (checked === 0) return { verdict: "unknown", checked, failed };
  const mismatch = strongChecked > 0 ? strongFailed > 0 : fuzzyFailed * 2 > fuzzyChecked;
  return { verdict: mismatch ? "mismatch" : "match", checked, failed: [...new Set(failed)] };
}
