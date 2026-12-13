import { egressFetch } from "./egress.js";
import * as cheerio from "cheerio";

export interface SerpResult {
  url: string;
  title: string;
  snippet?: string;
}

/**
 * Parse a DuckDuckGo HTML results page (html.duckduckgo.com/html/) into organic results.
 * DDG wraps target URLs in a `//duckduckgo.com/l/?uddg=<encoded>` redirect; we decode that
 * back to the real URL. Pure — no network. Non-http(s) targets and duplicates are dropped.
 */
export function parseDuckDuckGoHtml(html: string): SerpResult[] {
  const $ = cheerio.load(html);
  const out: SerpResult[] = [];
  const seen = new Set<string>();
  $("a.result__a, a.result-link").each((_, el) => {
    const $a = $(el);
    const rawHref = $a.attr("href");
    if (!rawHref) return;
    let target: string;
    try {
      const u = new URL(rawHref, "https://duckduckgo.com");
      target = u.searchParams.get("uddg") ?? u.toString();
    } catch {
      return;
    }
    if (target.startsWith("//")) target = "https:" + target;
    if (!/^https?:\/\//i.test(target)) return; // skip javascript:, mailto:, etc.
    // Organic external results always go through the /l/?uddg= redirect to a non-DDG
    // host. An href that resolves back to a duckduckgo.com host (an ad's y.js tracking
    // link, an internal settings/search link) is not an organic result — drop it
    // (mirrors the internal-host guard in parseBraveHtml).
    try {
      if (/(^|\.)duckduckgo\.com$/i.test(new URL(target).hostname)) return;
    } catch {
      return;
    }
    if (seen.has(target)) return;
    seen.add(target);
    const title = $a.text().trim();
    const snippet = ($a.closest(".result, .result__body, .web-result").find(".result__snippet").first().text() ||
      $a.closest("tr").next().find(".result-snippet").first().text()).trim();
    out.push({ url: target, title, ...(snippet ? { snippet } : {}) });
  });
  return out;
}

/**
 * Parse a Bing HTML results page (www.bing.com/search) into organic results. Organic
 * results are `li.b_algo`; ads (`li.b_ad`) are skipped. Bing hrefs are absolute. Pure.
 */
/**
 * Unwrap Bing's click-tracking redirect to the destination it points at.
 *
 * Organic Bing hrefs are `https://www.bing.com/ck/a?...&u=a1<base64url>&...`,
 * where the `u` payload is the real URL prefixed with a literal "a1". Returning
 * the wrapper verbatim, as this parser used to, hands the caller ten
 * `bing.com/ck/a?...` strings: they resolve in a browser but carry no host, so
 * anything filtering on the destination (EngageMate matching instagram.com
 * profiles, a dedupe by domain, a robots check) sees only bing.com and matches
 * nothing. Silent, and it looks like a working search.
 *
 * Returns null for a wrapper we cannot decode and for a link that stays on
 * bing.com after unwrapping (settings, image tabs, ads) -- neither is an
 * organic result. A non-bing href passes through untouched.
 */
export function unwrapBingHref(href: string): string | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (!/(^|\.)bing\.com$/i.test(url.hostname)) return href;
  const wrapped = url.searchParams.get("u");
  if (!wrapped) return null;
  const payload = wrapped.startsWith("a1") ? wrapped.slice(2) : wrapped;
  let decoded: string;
  try {
    decoded = Buffer.from(payload, "base64url").toString("utf8");
  } catch {
    return null;
  }
  if (!/^https?:\/\//i.test(decoded)) return null;
  try {
    // A wrapper that unwraps back to Bing is internal chrome, not a result.
    if (/(^|\.)bing\.com$/i.test(new URL(decoded).hostname)) return null;
  } catch {
    return null;
  }
  return decoded;
}

/** Bing's anonymous RSS response, with the same destination checks as HTML. */
export function parseBingRss(xml: string): SerpResult[] {
  const $ = cheerio.load(xml, { xml: true });
  const out: SerpResult[] = [];
  const seen = new Set<string>();
  $("rss > channel > item").each((_, item) => {
    const href = $(item).find("link").first().text().trim();
    if (!/^https?:\/\//i.test(href)) return;
    const url = unwrapBingHref(href);
    if (!url || seen.has(url)) return;
    seen.add(url);
    const title = $(item).find("title").first().text().trim();
    const snippet = $(item).find("description").first().text().trim();
    out.push({ url, title, ...(snippet ? { snippet } : {}) });
  });
  return out;
}

export function parseBingHtml(html: string): SerpResult[] {
  const $ = cheerio.load(html);
  const out: SerpResult[] = [];
  const seen = new Set<string>();
  $("li.b_algo").each((_, el) => {
    const $li = $(el);
    const $a = $li.find("h2 a[href]").first();
    const href = $a.attr("href");
    if (!href || !/^https?:\/\//i.test(href)) return;
    const target = unwrapBingHref(href);
    if (!target) return;
    if (seen.has(target)) return;
    seen.add(target);
    const title = $a.text().trim();
    const snippet = $li.find(".b_caption p").first().text().trim();
    out.push({ url: target, title, ...(snippet ? { snippet } : {}) });
  });
  return out;
}

/**
 * Parse a Brave Search HTML results page (search.brave.com/search) into organic results.
 * Results live in `.snippet` blocks; internal Brave links (same host as the search page)
 * and non-http(s) targets are dropped. `baseUrl` resolves relative hrefs. Pure.
 */
export function parseBraveHtml(baseUrl: string, html: string): SerpResult[] {
  const base = new URL(baseUrl);
  const $ = cheerio.load(html);
  const out: SerpResult[] = [];
  const seen = new Set<string>();
  $(".snippet a[href]").each((_, el) => {
    const $a = $(el);
    const href = $a.attr("href");
    if (!href) return;
    let u: URL;
    try {
      u = new URL(href, base);
    } catch {
      return;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return;
    if (u.host === base.host) return; // internal Brave link, not an organic result
    const url = u.toString();
    if (seen.has(url)) return;
    seen.add(url);
    const title = ($a.find(".title").first().text().trim() || $a.text().trim());
    const snippet = $a.closest(".snippet").find(".snippet-description").first().text().trim();
    out.push({ url, title, ...(snippet ? { snippet } : {}) });
  });
  return out;
}

/** Parse a Serper (google.serper.dev) JSON response into organic results. Pure. */
export function parseSerperJson(body: string): SerpResult[] {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return [];
  }
  const organic = (data as { organic?: unknown[] }).organic;
  if (!Array.isArray(organic)) return [];
  const out: SerpResult[] = [];
  const seen = new Set<string>();
  for (const r of organic) {
    const rec = r as { link?: unknown; title?: unknown; snippet?: unknown };
    if (typeof rec.link !== "string" || !/^https?:\/\//i.test(rec.link) || seen.has(rec.link)) continue;
    seen.add(rec.link);
    const title = typeof rec.title === "string" ? rec.title : "";
    const snippet = typeof rec.snippet === "string" ? rec.snippet.trim() : "";
    out.push({ url: rec.link, title, ...(snippet ? { snippet } : {}) });
  }
  return out;
}

/** Parse a SearXNG JSON response (`?format=json`) into organic results. Pure. */
export function parseSearxngJson(body: string): SerpResult[] {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return [];
  }
  const results = (data as { results?: unknown[] }).results;
  if (!Array.isArray(results)) return [];
  const out: SerpResult[] = [];
  const seen = new Set<string>();
  for (const r of results) {
    const rec = r as { url?: unknown; title?: unknown; content?: unknown };
    if (typeof rec.url !== "string" || !/^https?:\/\//i.test(rec.url)) continue;
    if (seen.has(rec.url)) continue;
    seen.add(rec.url);
    const title = typeof rec.title === "string" ? rec.title : "";
    const snippet = typeof rec.content === "string" ? rec.content.trim() : "";
    out.push({ url: rec.url, title, ...(snippet ? { snippet } : {}) });
  }
  return out;
}

/**
 * Challenge/interstitial markers specific to search front ends (lowercased).
 *
 * Distinct from core's generic `looksBlocked` markers: a SERP block is usually a
 * *well-formed, content-rich* page (Brave's captcha interstitial is ~73KB of SvelteKit
 * app shell), so the generic "tiny contentless stub" heuristic never fires and the page
 * parses cleanly to zero organic results. Without this list a rate-limited engine is
 * indistinguishable from a query that genuinely has no hits.
 */
const SERP_BLOCK_MARKERS = [
  "unusual traffic", // Google
  "our systems have detected", // Google
  "/sorry/index", // Google redirect target
  "verifying your browser", // SearXNG / Anubis
  "antibot/captcha", // SearXNG
  "captcha",
  "duckduckgo.com/anomaly.js", // DuckDuckGo Lite duck-image puzzle
  "anomaly-modal__title",
  "are you a robot",
  "before you continue to", // consent interstitial
  "detected unusual activity",
  // DuckDuckGo's own failure page. Not a challenge at all: it apologises and
  // offers a mailto with an anonymized error code. Observed on a production host
  // 2026-08-27 for every query including bare "coffee".
  "error getting results",
];

/**
 * A SERP response smaller than this, with zero parsed results, is not a real
 * answer whatever it says.
 *
 * The marker list above assumes a block is a content-rich interstitial, which
 * is true of Brave and Google. DuckDuckGo fails the OTHER way: a 273-byte stub
 * carrying no engine chrome, no result container and none of the markers. It
 * therefore read as a legitimate "no hits" page and the caller reported an
 * empty result for a search that never ran.
 *
 * Any genuine zero-hit page still ships the engine's full furniture -- search
 * box, footer, "no results matched" copy -- and runs to kilobytes. Nothing
 * near this floor is a real SERP, so the size alone is the signal.
 */
const MIN_PLAUSIBLE_SERP_BYTES = 1500;

/**
 * The upstream engines a metasearch response admits it could not reach.
 *
 * SearXNG answers 200 with `{"results":[], "unresponsive_engines":[["brave",
 * "Suspended: too many requests"], ["duckduckgo","CAPTCHA"], ...]}` when every
 * engine behind it is blocked. Parsed for results alone that is indistinguishable
 * from an honest zero-hit query — so a metasearch node whose upstreams were ALL
 * rate-limited used to be reported to the caller as a genuine empty answer, which
 * is the precise silent failure the escalation ladder exists to prevent.
 * Measured on a production host 2026-09-10: brave suspended, duckduckgo CAPTCHA,
 * startpage CAPTCHA, all while `/v1/search` looked like it was working.
 *
 * Returns the engine names, so the caller can say WHICH ones failed. Empty for a
 * response that names none, is not JSON, or is not SearXNG-shaped.
 */
export function unresponsiveEngines(body: string): string[] {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return [];
  }
  const raw = (data as { unresponsive_engines?: unknown }).unresponsive_engines;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((e) => (Array.isArray(e) ? e[0] : e))
    .filter((e): e is string => typeof e === "string" && e.length > 0);
}

/**
 * Heuristic: does this SERP response look like a block/challenge rather than real results?
 *
 * A challenge marker alone is not enough — a legitimate results page can mention
 * "captcha" (a query about captchas, a result title, an inline help link). The signal is
 * a marker **combined with** zero parsed organic results, which is the shape of every
 * interstitial: engine chrome present, result list absent. Callers pass the results they
 * already parsed so this stays pure and allocation-free.
 *
 * Returns false when results were parsed (the page worked, whatever else it mentions) and
 * false for a genuinely empty result set with no marker (a real zero-hit query), so
 * callers can retry only the former and avoid burning exits on the latter.
 */
export function serpLooksBlocked(
  body: string,
  results: readonly SerpResult[],
  opts: { json?: boolean } = {},
): boolean {
  if (results.length > 0) return false;
  // Two shapes of failure, not one. A content-rich interstitial is caught by a
  // marker; a truncated error stub is caught by its size. DuckDuckGo produces
  // the second and matched neither before this.
  //
  // The size floor applies to HTML engines ONLY. A JSON provider's honest empty
  // answer is `{"results":[]}` -- 14 bytes -- so applying it there would flag
  // every genuine zero-hit SearXNG query as a block and send the caller round
  // every other engine to rediscover the same nothing. That is the exact cost
  // the zero-hit case exists to avoid.
  if (!opts.json && body.trim().length < MIN_PLAUSIBLE_SERP_BYTES) return true;
  // A JSON metasearch answer has its own admission of failure. Zero results
  // AND named unresponsive upstreams is a block, not an empty query -- without
  // this the honest-zero path returns `[]` for a node whose every engine was
  // rate-limited, and the caller cannot tell the difference.
  if (opts.json && unresponsiveEngines(body).length > 0) return true;
  const lower = body.toLowerCase();
  return SERP_BLOCK_MARKERS.some((m) => lower.includes(m));
}

/**
 * Pull SearXNG's own explanation of an empty result set out of its JSON.
 *
 * SearXNG reports upstream failures in `unresponsive_engines` — pairs of engine name
 * and reason — and a body carrying them is NOT a working search that found nothing, it
 * is a meta-search whose engines all refused it. Observed on a production host 2026-09-14:
 *
 *   [["brave","Suspended: too many requests"],["duckduckgo","CAPTCHA"],
 *    ["google cse","Suspended: too many requests"],["startpage","Suspended: CAPTCHA"]]
 *
 * That is a precise, actionable diagnosis — every upstream engine is rate-limiting the
 * exit IP — and the parser used to discard it, leaving the caller a generic "returned a
 * challenge/interstitial" that pointed at the wrong thing entirely. Surfacing it is the
 * difference between an operator fixing egress and an operator re-running the query.
 *
 * Returns [] for HTML bodies, malformed JSON, or a genuinely clean response.
 */
export function searxngUnresponsiveEngines(body: string): string[] {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return [];
  }
  const raw = (data as { unresponsive_engines?: unknown }).unresponsive_engines;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (Array.isArray(item)) {
      const [engine, reason] = item as unknown[];
      if (typeof engine !== "string") continue;
      out.push(typeof reason === "string" && reason ? `${engine}: ${reason}` : engine);
    } else if (typeof item === "string") {
      out.push(item);
    }
  }
  return out;
}

/**
 * Pull the host out of a `site:<host>` operator, if the query carries one.
 *
 * Exists because an engine that IGNORES the operator is indistinguishable, from
 * the parse alone, from one that honoured it and found other things. Observed
 * on a production host 2026-08-27: Bing echoed "specialty coffee roaster
 * site:instagram.com" in the page title and returned ten organic results, none
 * on instagram.com, and a DIFFERENT unrelated set on each request -- youtube,
 * then windy.app, then thomsonlinear. Shared residential exits get served
 * results that are not answers to the query asked.
 *
 * `site:` is the one operator whose contract can be checked mechanically from
 * the results alone, so it is the one enforced.
 */
export function siteOperatorHost(query: string): string | null {
  return siteOperator(query)?.host ?? null;
}

/**
 * The host and optional path prefix of a `site:` operator. `site:linkedin.com/in`
 * restricts to linkedin.com profile URLs; before the path was parsed the whole
 * operator was skipped and nothing was enforced.
 */
export function siteOperator(query: string): { host: string; path?: string } | null {
  const m = /(?:^|\s)site:([A-Za-z0-9.-]+\.[A-Za-z]{2,})(\/[^\s]*)?(?=\s|$)/i.exec(query);
  if (!m) return null;
  const path = m[2]?.replace(/\/+$/, "").toLowerCase();
  return { host: m[1]!.toLowerCase(), ...(path ? { path } : {}) };
}

/** Is this URL's path the operator's path or below it (segment boundary, not a prefix of a word)? */
function underPath(url: string, path: string | undefined): boolean {
  if (!path) return true;
  try {
    const p = new URL(url).pathname.toLowerCase();
    return p === path || p.startsWith(`${path}/`);
  } catch {
    return false;
  }
}

/** Is this URL on `host`, or a subdomain of it? */
function onHost(url: string, host: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === host || h.endsWith(`.${host}`);
  } catch {
    return false;
  }
}

/**
 * Keep only results the `site:` operator actually allows.
 *
 * Returns the surviving results, and whether the engine plainly ignored the
 * operator (it returned results, and NONE of them qualified). The caller treats
 * that as an unusable engine rather than an empty answer: passing ten
 * off-target rows to something filtering for instagram.com profiles yields
 * silence that looks like "no matches", which is the failure this whole path
 * keeps producing.
 */
export function enforceSiteOperator(
  query: string,
  results: readonly SerpResult[],
): { results: SerpResult[]; ignored: boolean } {
  const op = siteOperator(query);
  if (!op) return { results: [...results], ignored: false };
  const kept = results.filter((r) => onHost(r.url, op.host) && underPath(r.url, op.path));
  return { results: kept, ignored: results.length > 0 && kept.length === 0 };
}

/**
 * Words too common to carry topic, so their presence in a result proves nothing.
 * Deliberately short: every word here is a word we decline to score on, and an
 * over-long list shrinks the evidence that keeps a good result set from being
 * discarded.
 */
const SERP_STOPWORDS = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "any", "can", "had", "her", "was",
  "one", "our", "out", "day", "get", "has", "him", "his", "how", "its", "new", "now", "old",
  "see", "two", "who", "boy", "did", "way", "with", "from", "that", "this", "have", "what",
  "when", "where", "which", "your", "about", "into", "than", "then", "them", "these", "some",
]);

/** Shortest token we will score on. Below this a match is noise, not evidence. */
const MIN_SCOREABLE_TERM = 3;

/**
 * Fewest scoreable query terms before we will judge a set off-topic at all.
 *
 * A short query gets few chances to match, and legitimate result sets routinely
 * answer one without repeating its tokens — a brand page, a synonym, a topic
 * hub, or simply a SERP that returned no snippets, leaving only titles and URLs
 * to score on. Calling those junk would break working search to catch nothing.
 *
 * Three is where "not one row carried any of these" stops being thin. Both junk
 * sets observed on a production host carried six terms, so the evidence this check
 * needs is only ever present on longer queries anyway, and the floor costs
 * nothing real. It was briefly 2, which flagged `foo bar` against three
 * bare-title results — a set no person would call wrong.
 */
const MIN_SCOREABLE_TERMS_TO_JUDGE = 3;

/** Lowercase, drop the `site:` operator, and reduce to ASCII alphanumeric words. */
function serpTokens(text: string): string[] {
  return text
    .toLowerCase()
    // The operator is a FILTER, not a topic. enforceSiteOperator already checked
    // the host; scoring on it too would let any on-host row pass as on-topic
    // however unrelated it is to what was asked.
    .replace(/(?:^|\s)site:[a-z0-9.-]+/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter(Boolean);
}

/**
 * Does a result set share NO vocabulary at all with the query it answers?
 *
 * The failure this exists for is not a block and not an empty page: it is ten
 * well-formed organic results about something else. Observed on a production host
 * 2026-09-14 — "ATARC AI working group federal agency events" came back as ten
 * rows about a distance calculator, and another query as Chinese-language pizza
 * pages. Every row parsed cleanly, so `results.length > 0` read as success and
 * the caller could not tell it from a real answer. That is the worst shape of
 * failure available: wrong data wearing the costume of right data.
 *
 * Shared residential exits are the mechanism — the same one already documented
 * on {@link siteOperatorHost}, where Bing answered a `site:` query with ten
 * off-host rows and a DIFFERENT unrelated set on each request.
 *
 * The test is deliberately the weakest one that still catches this: junk only
 * when NOT ONE result carries ANY scoreable query term, across title, snippet
 * and URL together. A real SERP returns tangential rows all the time, and a
 * false positive here silently breaks working search — so a single hit anywhere
 * in the set is enough to keep it. Returns false when there is nothing to judge
 * (no results, or a query with no scoreable term), because guessing there would
 * discard real answers to pay for a check that cannot see anything.
 */
export function serpResultsOffTopic(query: string, results: readonly SerpResult[]): boolean {
  if (results.length === 0) return false;
  const terms = [
    ...new Set(
      serpTokens(query).filter((t) => t.length >= MIN_SCOREABLE_TERM && !SERP_STOPWORDS.has(t)),
    ),
  ];
  if (terms.length < MIN_SCOREABLE_TERMS_TO_JUDGE) return false;
  const haystack = ` ${results
    .flatMap((r) => serpTokens(`${r.title} ${r.snippet ?? ""} ${r.url}`))
    .join(" ")} `;
  // Substring rather than whole-word, plus a trailing-s fold both ways, so
  // plural/singular drift ("events" vs "event") counts as the match it plainly
  // is. Both choices err toward KEEPING a set, which is the safe direction.
  const hit = (t: string) =>
    haystack.includes(t) || haystack.includes(`${t}s`) || (t.endsWith("s") && haystack.includes(t.slice(0, -1)));
  return !terms.some(hit);
}

/** Extra config a provider may need (e.g. a self-hosted SearXNG instance URL). */
export interface SerpProviderOpts {
  searxngBaseUrl?: string;
  /** Serper (paid Google results). Sent only as a request header, never in a URL. */
  serperApiKey?: string;
}

/**
 * Resolve provider options from the environment, in ONE place.
 *
 * Both search call sites (the REST facade and the MCP site-tools) need the
 * SearXNG base URL, and each used to read HYPERCRAWL_SEARXNG_URL itself. That is
 * how the REST path shipped without it at all -- two copies, one forgotten.
 * A provider's configuration is resolved here so a new one is wired once.
 */
export function serpOptsFromEnv(env: Record<string, string | undefined>): SerpProviderOpts {
  return {
    ...(env.HYPERCRAWL_SEARXNG_URL ? { searxngBaseUrl: env.HYPERCRAWL_SEARXNG_URL } : {}),
    ...(env.HYPERCRAWL_SERPER_API_KEY ? { serperApiKey: env.HYPERCRAWL_SERPER_API_KEY } : {}),
  };
}

/**
 * The HTTP fetch for a search's JSON providers. A SearXNG base URL the operator set
 * (HYPERCRAWL_SEARXNG_URL, i.e. `configured`) is trusted as is, because a private
 * node on the deployment's own network is the normal setup. A base URL supplied per
 * call that differs from it is caller input, so every request then goes through
 * {@link egressFetch}: public destinations only, pinned DNS, re-checked redirects.
 */
export function serpHttpFetch(requested: SerpProviderOpts, configured: SerpProviderOpts): typeof fetch {
  const callerBase = requested.searxngBaseUrl;
  return !callerBase || callerBase === configured.searxngBaseUrl ? fetch : egressFetch;
}

/** Wall-clock limits on a search: the whole escalation, and any single engine. */
export interface SearchBudget {
  totalMs: number;
  perEngineMs: number;
}

/**
 * How long a search may take before it must answer with an error.
 *
 * THE ESCALATION LADDER HAD NO CLOCK. It walks up to four engines, each a real
 * browser navigation whose own timeout is 30s, so a fully-blocked engine set cost
 * ~85-95s of wall time with nothing returned until the last one gave up.
 * Measured on a production host 2026-09-10 with the egress proxy 407ing: duckduckgo
 * 22.8s, brave 30.6s, bing 30.7s. Every caller's HTTP read timeout fired first,
 * so the request surfaced as a bare `ReadTimeout` -- no engine names, no reason,
 * nothing to act on. The server knew exactly what was wrong and never got to say
 * it.
 *
 * A budget fixes the shape of the failure, not the failure: the ladder still
 * tries every engine it has time for, then RETURNS an error naming what it tried.
 * Defaults leave response time inside a typical 25s agent tool deadline.
 */
export function searchBudgetFromEnv(env: Record<string, string | undefined>): SearchBudget {
  const num = (raw: string | undefined, fallback: number): number => {
    const n = Number(raw);
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
  };
  return {
    totalMs: num(env.HYPERCRAWL_SEARCH_BUDGET_MS, 45_000),
    perEngineMs: num(env.HYPERCRAWL_SEARCH_ENGINE_TIMEOUT_MS, 20_000),
  };
}

/** A pluggable search provider: builds the query URL and parses the response body. */
export interface SerpProvider {
  id: string;
  /** Whether the response body is JSON (vs HTML) — steers content-type handling by the caller. */
  json?: boolean;
  /** Fixed public HTML endpoint that can be read without a browser or proxy session. */
  publicSearchUrl?: (query: string) => string;
  searchUrl(query: string, opts?: SerpProviderOpts): string;
  /** Extra fetch options for a JSON provider, such as an API key header kept out of the URL. */
  request?(query: string, opts?: SerpProviderOpts): RequestInit;
  parse(body: string, baseUrl: string): SerpResult[];
}

const duckduckgo: SerpProvider = {
  id: "duckduckgo",
  searchUrl: (q) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
  publicSearchUrl: (q) => `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(q)}`,
  parse: (body) => parseDuckDuckGoHtml(body),
};

const bing: SerpProvider = {
  id: "bing",
  searchUrl: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}`,
  publicSearchUrl: (q) => `https://www.bing.com/search?format=rss&q=${encodeURIComponent(q)}`,
  parse: (body) => /<rss\b/i.test(body) ? parseBingRss(body) : parseBingHtml(body),
};

const brave: SerpProvider = {
  id: "brave",
  searchUrl: (q) => `https://search.brave.com/search?q=${encodeURIComponent(q)}`,
  parse: (body, baseUrl) => parseBraveHtml(baseUrl, body),
};

const searxng: SerpProvider = {
  id: "searxng",
  json: true,
  searchUrl: (q, opts) => {
    const base = opts?.searxngBaseUrl;
    if (!base) throw new Error("searxng provider requires a base URL (searxngBaseUrl / HYPERCRAWL_SEARXNG_URL)");
    return `${base.replace(/\/$/, "")}/search?q=${encodeURIComponent(q)}&format=json`;
  },
  parse: (body) => parseSearxngJson(body),
};

/**
 * Paid Google results through Serper. Free engines throttle the production host's exits
 * (Bing answers with first-word-only results, DuckDuckGo challenges, Brave 429s;
 * measured 2026-10-13), so person lookups need one source that answers reliably.
 * It runs after the private SearXNG node, so it is billed only when SearXNG misses.
 */
const serper: SerpProvider = {
  id: "serper",
  json: true,
  searchUrl: (q, opts) => {
    if (!opts?.serperApiKey) throw new Error("serper provider requires HYPERCRAWL_SERPER_API_KEY");
    return `https://google.serper.dev/search?q=${encodeURIComponent(q)}`;
  },
  request: (_q, opts) => ({ headers: { "X-API-KEY": opts?.serperApiKey ?? "" } }),
  parse: (body) => parseSerperJson(body),
};

/** All built-in search providers, keyed by id. */
export const SERP_PROVIDERS = { duckduckgo, bing, brave, searxng, serper } satisfies Record<string, SerpProvider>;

/** Look up a provider by id (undefined when unknown). */
export function getSerpProvider(id: string): SerpProvider | undefined {
  return Object.hasOwn(SERP_PROVIDERS, id)
    ? (SERP_PROVIDERS as Record<string, SerpProvider>)[id] : undefined;
}

/**
 * The engine order for a search, shared by REST and MCP so the two cannot drift:
 * a configured SearXNG node first, then the public engines. Site queries try
 * Bing RSS, then DuckDuckGo Lite, then Brave.
 * An explicit `preferred` engine leads.
 */
export function serpProviderOrder(
  query: string,
  opts: { searxngConfigured: boolean; serperConfigured?: boolean; preferred?: string },
): string[] {
  const all = Object.keys(SERP_PROVIDERS).filter((id) => id !== "serper");
  const publicOrder = siteOperatorHost(query) ? ["bing", "duckduckgo", ...all.filter((id) => !["bing", "duckduckgo"].includes(id))] : all;
  const engines = publicOrder.filter((id) => id !== "searxng");
  const fallback = [
    ...(opts.searxngConfigured ? ["searxng"] : []),
    ...(opts.serperConfigured ? ["serper"] : []),
    ...engines,
  ];
  return opts.preferred ? [opts.preferred, ...fallback.filter((id) => id !== opts.preferred)] : fallback;
}

/**
 * Engine order for the REST search route (the PR's rule): a pinned provider is tried
 * alone; a site: query tries Brave first; otherwise DuckDuckGo leads. SearXNG leads
 * when configured. The MCP route keeps serpProviderOrder above.
 */
export function restSerpOrder(
  query: string,
  opts: { searxngConfigured: boolean; serperConfigured?: boolean; preferred?: string },
): string[] {
  if (opts.preferred) return [opts.preferred];
  const engines = siteOperatorHost(query) ? ["brave", "duckduckgo", "bing"] : ["duckduckgo", "bing", "brave"];
  return [
    ...(opts.searxngConfigured ? ["searxng"] : []),
    ...engines,
    ...(opts.serperConfigured ? ["serper"] : []),
  ];
}

/**
 * Stop waiting on `p` after `ms`. `fetchHtml` can climb several browser
 * navigations (direct, captcha, proxy, unblocker), so a navigation timeout alone
 * does not bound an ENGINE; this does. The navigation timeout still cancels the page.
 */
export function withDeadline<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bell = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} exceeded its ${ms}ms slice`)), ms);
  });
  return Promise.race([p, bell]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}
