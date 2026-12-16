import { z } from "zod";
import { egressUrl } from "./egress-url.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { fetchPublicText, UnsafePublicUrl } from "./public-fetch.js";
import { SearchMeasurement } from "./search-measurement.js";
import { tryPublicSerp } from "./public-serp.js";
import { recoverSerpTopic } from "./topic-recovery.js";
import { recordSearxngAttempt, validSearxngResponse } from "./searxng-health.js";
import { linkedInSiteQuery, type LinkedInSearcher } from "./collector-client.js";
import { ledgerSpend, type SpendSink } from "./spend-ledger.js";
import { assessBlock, classifyPage, crawlBudgetMs, documentFromHtml, looksBlocked, looksSoft404, type PageClass, type SerpRelevanceJudge, createSerpRelevanceJudgeFromEnv, shouldRetryForJev } from "@hypercrawl/core";
import { parseSitemap, extractLinks, traverse, htmlToMarkdown, parseRobots, getSerpProvider, serpLooksBlocked, rankRelevantSerpResults, rankContextualSerpResults, serpResultsDegraded, normalizeSerpContext, enforceSiteOperator, envProxyPoolUrls, serpProviderOrder, searchBudgetFromEnv, withDeadline, contentHash, dataHash, classifyChange, removedUrls, type SerpResult, type TraverseDeps, serpOptsFromEnv, serpHttpFetch } from "@hypercrawl/core";

/** robots.txt matcher: given a URL's pathname, is it crawlable? */
type RobotsFilter = (pathname: string) => boolean;

/** The subset of an AcquireOutcome the crawl aggregates (structural, keeps us decoupled). */
export interface AcquireOutcomeLike {
  data?: unknown;
  markdown?: string;
  via?: string;
  blocked?: boolean;
  reason?: string;
  costUsd?: number;
  slotSeconds?: number;
}

/** Structural snapshot (matches @hypercrawl/registry's CrawlSnapshot without importing it). */
export interface CrawlSnapshotLike {
  streamKey: string;
  intent: "markdown" | "data";
  seedUrl: string;
  hashes: Record<string, string>;
  updatedAt?: Date;
}

/** Narrow slice of ServerDeps the site tools need (keeps this module decoupled). */
export interface SiteToolDeps {
  /** Fetches a page. The server's fetchHtml paces each request per host, so these tools do not wait on their own. */
  fetchHtml: (url: string, opts?: { backend?: "playwright"; headless?: boolean; timeoutMs?: number }) => Promise<string>;
  /** Like fetchHtml but keeps the escalation verdict, so search can tell a challenge page
   *  apart from a genuinely empty result set and retry the former on the next proxy exit.
   *  Optional: callers that only supply fetchHtml lose retries, not correctness. */
  fetchPage?: (
    url: string,
    opts?: { backend?: "playwright"; headless?: boolean; timeoutMs?: number },
  ) => Promise<{ html: string; blocked: boolean; via?: string }>;
  registry: { recordRequest: (tenantId: string, host: string, status: string) => Promise<unknown> };
  tenantId: string;
  /** Run the acquire() ladder on one URL (buildAcquireRunner). Enables crawl_site's data intent. */
  runAcquire?: (
    url: string,
    opts?: { needle?: string; maxUsd?: number; maxSlotSeconds?: number; backend?: "playwright"; headless?: boolean },
  ) => Promise<AcquireOutcomeLike>;
  /** Raw HTTP GET (returns the body text). Used for JSON SERP providers (SearXNG) where a
   *  browser render would mangle the JSON. Defaults to global fetch. */
  httpFetch?: (url: string, init?: RequestInit) => Promise<string>;
  /** LinkedIn's own search on the person's Mac (collector-client.ts). Throws when there is none for this tenant. */
  linkedInSearch?: LinkedInSearcher;
  /** Optional advisory JEV judge for ambiguous SERP result sets. */
  serpRelevanceJudge?: SerpRelevanceJudge;
  /** Daily spend ledger (a judge that reports costUsd is a paid model call). */
  recordSpend?: SpendSink;
  /** Anonymous public HTTP transport; never the authenticated/session browser path. */
  publicHttpFetch?: (url: string) => Promise<string>;
  /** DB-backed snapshot store for `track` (structural — keeps this module decoupled).
   *  Absent when the server runs without a database; track then degrades loud. */
  snapshots?: {
    load: (tenantId: string, streamKey: string) => Promise<CrawlSnapshotLike | null>;
    save: (tenantId: string, snap: CrawlSnapshotLike) => Promise<void>;
  };
}

/** Most of a search budget LinkedIn's own search may use; a cold start plus one search took 17 s. */
const LINKEDIN_SEARCH_MS = 30_000;

/** Shared input schema: a seed URL plus scope + bound + browser knobs. */
const scopeShape = {
  url: egressUrl(),
  maxPages: z.number().int().positive().optional().describe("Max pages fetched; also caps the returned URL list. Default 50."),
  maxDepth: z.number().int().min(0).optional(),
  sameOrigin: z.boolean().optional(),
  includePaths: z
    .array(z.string())
    .optional()
    .describe("Pathname patterns to keep. No `*` = that path and everything under it (\"/docs/\"); with `*` = anchored glob (\"/blog/*.html\")."),
  excludePaths: z.array(z.string()).optional().describe("Pathname patterns to drop, same syntax as includePaths; exclude wins."),
  respectRobots: z.boolean().optional(),
  concurrency: z.number().int().positive().optional(),
  backend: z.literal("playwright").optional(),
  headless: z.boolean().optional(),
  fetchMode: z.enum(["browser", "public-http-first"]).optional(),
};

interface ScopeArgs {
  url: string;
  maxPages?: number;
  maxDepth?: number;
  sameOrigin?: boolean;
  includePaths?: string[];
  excludePaths?: string[];
  /** Opt-in: obey the site's robots.txt (default off, matching the stealth-scraper posture). */
  respectRobots?: boolean;
  /** Pages fetched in parallel per wave (default 3). */
  concurrency?: number;
  backend?: "playwright";
  headless?: boolean;
  fetchMode?: "browser" | "public-http-first";
}

/** crawl_site adds intent selection + the data-intent knobs (needle + aggregate budget). */
const crawlShape = {
  ...scopeShape,
  intent: z.enum(["markdown", "data"]).optional(),
  needle: z.string().optional(),
  maxUsd: z.number().positive().optional(),
  maxSlotSeconds: z.number().positive().optional(),
  previousHashes: z.record(z.string(), z.string()).optional(),
  track: z.boolean().optional(),
  trackAs: z.string().min(1).optional(),
};

interface CrawlArgs extends ScopeArgs {
  intent?: "markdown" | "data";
  needle?: string;
  /** Aggregate USD budget across the whole crawl (not per page). */
  maxUsd?: number;
  /** Aggregate agent slot-seconds budget across the whole crawl. */
  maxSlotSeconds?: number;
  /** A prior crawl's { url: hash } map. When set, each page is classified
   *  new/unchanged/changed and top-level `removed` lists dropped URLs. */
  previousHashes?: Record<string, string>;
  /** Opt into DB-backed change tracking: load the stream's stored baseline,
   *  classify each page against it, save this crawl as the new baseline.
   *  Overrides previousHashes when both are passed (loud note in `tracking`). */
  track?: boolean;
  /** Stream name for track. Default: `${origin}${pathname}#${intent}` of the seed. */
  trackAs?: string;
}

function fetchOptsOf(a: ScopeArgs): { backend?: "playwright"; headless?: boolean } {
  return {
    ...(a.backend ? { backend: a.backend } : {}),
    ...(a.headless !== undefined ? { headless: a.headless } : {}),
  };
}

/** TMN-1813 AC 4: distinguishable states for the crawl side. See docs/error-codes.md.
 *  Kept flat and stringy on purpose — matches the search envelope shape #276 landed
 *  ({blocked, attempts, error}). Adds `code` and `retryable` so a caller can filter
 *  without grepping the human message. Exported so rest-wiring uses the same table. */
export interface CrawlEnvelope {
  code: "CHALLENGE" | "TIMEOUT" | "BLOCKED_403" | "BLOCKED_429" | "UNREACHABLE" | "EMPTY" | "APP_SHELL" | "AUTH_WALL" | "UNKNOWN";
  retryable: boolean;
  error: string;
  /** What kind of page the body was (see core classifyPage). Set for body problems, not fetch errors. */
  pageClass?: PageClass;
}

/** Classify a fetch failure into one of the crawl envelope codes.
 *  Runs on `deps.fetchHtml`'s thrown error string. Signals come from Playwright
 *  ("Timeout 30000ms exceeded"), node's undici (ENOTFOUND, ECONNREFUSED), or the
 *  raw HTTP status when the browser rung surfaces it. Unknown failures retain
 *  their own code so callers do not mistake them for an upstream refusal. */
export function classifyCrawlError(err: unknown): CrawlEnvelope {
  const message = err instanceof Error ? err.message : String(err);
  if (/timeout|ETIMEDOUT/i.test(message)) {
    return { code: "TIMEOUT", retryable: true, error: message };
  }
  if (/ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ENETUNREACH|getaddrinfo|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_REFUSED/i.test(message)) {
    return { code: "UNREACHABLE", retryable: true, error: message };
  }
  if (/\b429\b|rate.?limit/i.test(message)) {
    return { code: "BLOCKED_429", retryable: true, error: message };
  }
  if (/\b403\b|forbidden|access.?denied/i.test(message)) {
    return { code: "BLOCKED_403", retryable: false, error: message };
  }
  // "blocked or empty" is what fetchSiteHtml throws for the public-first path;
  // treat it as a challenge because the caller can retry with a different fetch mode.
  if (/blocked or empty|challenge|interstitial/i.test(message)) {
    return { code: "CHALLENGE", retryable: true, error: message };
  }
  return { code: "UNKNOWN", retryable: false, error: message };
}

/** Explicit interstitial/challenge markers. looksBlocked() also fires on
 *  short empty pages via its size floor, which conflates "the page is empty"
 *  with "the page is a CAPTCHA" — the distinction the audit could not make.
 *  These markers pick out challenges specifically so EMPTY stays distinct. */
const CHALLENGE_MARKERS = [
  "cf-chl",
  "checking your browser",
  "please complete the captcha",
  "verify you are human",
  "distil_r_captcha",
  "anomaly detected",
  "unusual traffic",
  "prove you are human",
  "prove you're human",
];

/**
 * Hard WAF denial bodies (Akamai / Imperva / etc.). Distinct from CHALLENGE:
 * these pages already refused the request; retrying the same exit will not help.
 * Phrases are kept specific so a marketing page that mentions "access denied"
 * in prose is less likely to false-positive than a bare substring hunt.
 */
const HARD_DENIAL_MARKERS = [
  "you don't have permission to access", // Akamai edgesuite
  "errors.edgesuite.net",
  "request unsuccessful. incapsula",
  "access denied</h1>",
  "<h1>access denied</h1>",
  "# access denied",
];

/** Classify a page whose fetch SUCCEEDED but whose body cannot serve the caller.
 *  A challenge marker in the body ⇒ CHALLENGE (retryable from another exit).
 *  A hard WAF denial body ⇒ BLOCKED_403 (not usable content — #230 lincoln baseline).
 *  Soft-404 boilerplate ⇒ EMPTY (dead URL, not usable company content).
 *  Empty markdown otherwise ⇒ EMPTY (retrying gets the same nothing).
 *  Returns undefined when the body carries usable content. */
function classifyBodyProblem(html: string, richContent = false): CrawlEnvelope | undefined {
  // An extracted PDF/Office document: judge its text, never its words as markers.
  const doc = documentFromHtml(html);
  if (doc) {
    return doc.markdown.trim()
      ? undefined
      : { code: "EMPTY", retryable: false, error: "the document has no extractable text" };
  }
  const lower = html.toLowerCase();
  // The markers are plain substrings of the whole document. On a page with plenty of prose
  // (core classifyPage's rich-text) they are a footer script or a hidden form, not the page.
  if (!richContent && CHALLENGE_MARKERS.some((m) => lower.includes(m))) {
    return {
      code: "CHALLENGE",
      retryable: true,
      error: "upstream served an interstitial or challenge page instead of content",
    };
  }
  if (!richContent && HARD_DENIAL_MARKERS.some((m) => lower.includes(m))) {
    return {
      code: "BLOCKED_403",
      retryable: false,
      error: "upstream served an access-denied / WAF refusal page instead of content",
    };
  }
  if (looksSoft404(lower, { richContent })) {
    return {
      code: "EMPTY",
      retryable: false,
      error: "upstream answered 200 but the body is a soft-404 / document-not-found page",
    };
  }
  const markdown = htmlToMarkdown(html).trim();
  if (!markdown) {
    return {
      code: "EMPTY",
      retryable: false,
      error: "upstream answered 200 but the body had no usable content",
    };
  }
  // Chrome-heavy AEM/SPA stubs (Parker about): tens of KB of nav/chrome HTML but
  // markdown collapses to a lone heading. Require both signals so short fixture
  // pages like `<h1>Coffee</h1>` stay usable in unit tests.
  if (
    /^#\s+[^\n#]+$/.test(markdown) &&
    html.length >= 5_000 &&
    markdown.length < 80
  ) {
    return {
      code: "EMPTY",
      retryable: false,
      error: "upstream answered 200 but the body had no usable content",
    };
  }
  return undefined;
}

/** Options for {@link classifyCrawlBody}. */
export interface CrawlBodyOptions {
  /** HTTP status of the final document, when the fetch layer kept it. */
  status?: number;
  /** The html is a post-render DOM. Default true: crawl fetches render in a browser. */
  rendered?: boolean;
  /** The requested URL (a login page requested at a login URL is not a wall). */
  url?: string;
  /**
   * The escalation ladder's verdict on this body (`EscalateResult.blocked`). A ladder that
   * ended blocked saw a block status or block markup; when the status was lost on the way,
   * this flag still keeps the page from passing as content.
   */
  blocked?: boolean;
}

/**
 * A site turning this browser away ("your browser is deprecated", "unsupported client"):
 * the page served is an interstitial, not the content. Checked on pages without much prose.
 */
const UNSUPPORTED_CLIENT =
  /\bunsupported (?:browser|client)\b|\bbrowser is (?:deprecated|outdated|no longer supported|not supported|unsupported|not compatible)\b|\bbrowser isn['’]t (?:compatible|supported)\b|\bbrowser not supported\b|\bnot optimized for your browser\b/;

/**
 * The turn-away must BE the page: at most this much visible text, the same ceiling core
 * classifyPage uses for a sign-in gate. A docs page with an "upgrade your browser" banner
 * above its article has more.
 */
const UNSUPPORTED_CLIENT_MAX_TEXT = 700;

/** Phrases of a site's own server-error page (often only in image alt text). */
const SERVER_ERROR_MARKERS = [
  "something went wrong on our end",
  "internal server error",
  "503 service unavailable",
  "502 bad gateway",
  "504 gateway time-out",
  "504 gateway timeout",
  "service temporarily unavailable",
];
/** A server-error page is short: under this much markdown it cannot also be an article. */
const SERVER_ERROR_MAX_MARKDOWN = 1500;
/**
 * Without a 5xx status, the page must be essentially only the error: once the marker
 * phrases are taken out, at most this many words of visible text remain (a logo, a
 * "go back" link). A how-to or Q&A that discusses the error has more to say.
 */
const SERVER_ERROR_MAX_OTHER_WORDS = 40;

/**
 * What a reader sees: the title, the body text and image alt text (error pages often
 * carry their message only in an image), without scripts, styles or templates.
 */
function visibleText(html: string): string {
  const alts = [...html.matchAll(/<img\b[^>]*?\balt\s*=\s*("([^"]*)"|'([^']*)')/gi)].map((m) => m[2] ?? m[3] ?? "");
  const text = html
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ");
  return `${text} ${alts.join(" ")}`
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * A short page that is the site's server-error page. With a 5xx status a short page is
 * enough. Without one, a marker must be in what a reader sees (not a script), and the
 * page must be essentially only that error, so a short article about a 502 stays content.
 */
function looksServerErrorPage(html: string, status?: number): boolean {
  const fivexx = status !== undefined && status >= 500 && status < 600;
  if (!fivexx) {
    if (!SERVER_ERROR_MARKERS.some((m) => html.toLowerCase().includes(m))) return false;
    const seen = visibleText(html);
    if (!SERVER_ERROR_MARKERS.some((m) => seen.includes(m))) return false;
    let rest = seen;
    for (const m of SERVER_ERROR_MARKERS) rest = rest.split(m).join(" ");
    const otherWords = rest.split(/[^\p{L}\p{N}]+/u).filter(Boolean).length;
    if (otherWords > SERVER_ERROR_MAX_OTHER_WORDS) return false;
  }
  return htmlToMarkdown(html).trim().length < SERVER_ERROR_MAX_MARKDOWN;
}

/**
 * {@link classifyBodyProblem} plus the page class (core `classifyPage`). Bot blocks, soft-404s
 * and empty bodies keep their existing codes and gain `pageClass`. A body the old checks
 * accepted as content is rejected here when it is an app shell (APP_SHELL) or a sign-in wall
 * (AUTH_WALL), instead of travelling on as ordinary content. Neither is retryable: the fetch
 * already rendered the page, and a login wall needs an account, not another exit.
 */
export function classifyCrawlBody(html: string, opts: CrawlBodyOptions = {}): CrawlEnvelope | undefined {
  const page = classifyPage(html, opts.status, { rendered: opts.rendered ?? true, ...(opts.url ? { url: opts.url } : {}) });
  // Bot block from status or block markup (the same signals as the ladder's looksBlocked):
  // a 403 / 429 page or a vendor challenge without one of the marker phrases above.
  // Weak phrases alone ("captcha", "access denied" on a thin page) also fit a short page
  // that talks about them; they keep their old treatment (served unless a marker above fires).
  // A 503 whose body is the site's own server-error page stays UNREACHABLE (below).
  const weakOnly = page.class === "bot-block" && page.reasons.every((r) => r.startsWith("weak:"));
  const outageOnly = page.class === "bot-block" && page.reasons.every((r) => r === "status:503") && looksServerErrorPage(html, opts.status);
  const botBlock = (page.class === "bot-block" && !weakOnly && !outageOnly) ||
    (opts.blocked === true && page.class === "content" && !assessBlock(html).reasons.some((r) => r.startsWith("shell:")));
  const problem = classifyBodyProblem(html, page.class === "content" && page.reasons.includes("rich-text"));
  if (botBlock && problem?.code !== "CHALLENGE" && problem?.code !== "BLOCKED_403") {
    const status = opts.status;
    return status === 429
      ? { code: "BLOCKED_429", retryable: true, error: "upstream rate-limited the request (429) instead of serving content", pageClass: "bot-block" }
      : status === 401 || status === 403 || status === 407
        ? { code: "BLOCKED_403", retryable: false, error: `upstream refused the request (${status}) instead of serving content`, pageClass: "bot-block" }
        : { code: "CHALLENGE", retryable: true, error: "upstream served a bot challenge or block page instead of content", pageClass: "bot-block" };
  }
  if (problem) {
    const botCode = problem.code === "CHALLENGE" || problem.code === "BLOCKED_403";
    const pageClass: PageClass = botCode ? "bot-block" : page.class === "content" || page.class === "bot-block" ? "empty" : page.class;
    return { ...problem, pageClass };
  }
  const seen = page.class === "content" && !page.reasons.includes("rich-text") ? visibleText(html) : "";
  if (seen.length > 0 && seen.length <= UNSUPPORTED_CLIENT_MAX_TEXT && UNSUPPORTED_CLIENT.test(seen)) {
    return {
      code: "CHALLENGE",
      retryable: false,
      error: "upstream served an unsupported-browser interstitial instead of content (the site refuses this client)",
      pageClass: "bot-block",
    };
  }
  if (looksServerErrorPage(html, opts.status)) {
    return {
      code: "UNREACHABLE",
      retryable: true,
      error: "upstream served a server-error page (5xx / 'something went wrong') instead of content",
      pageClass: "empty",
    };
  }
  if (page.class === "app-shell") {
    return {
      code: "APP_SHELL",
      retryable: false,
      error: "upstream served an application shell: the page has no content until its JavaScript produces it",
      pageClass: "app-shell",
    };
  }
  if (page.class === "auth-wall") {
    return {
      code: "AUTH_WALL",
      retryable: false,
      error: "the page is a sign-in wall: the requested content needs an account (use a saved session for this site)",
      pageClass: "auth-wall",
    };
  }
  return undefined;
}

/** What a read path decided about a body: serve it, or which kind of refusal. */
export type ReadPageState = "content" | "blocked" | "app_shell" | "empty";

export interface PageStateVerdict {
  state: ReadPageState;
  /** Why: the envelope code and page class, or `content`. */
  reason: string;
  /** The typed refusal for a non-content state (the read verbs' existing error shape). */
  envelope?: CrawlEnvelope;
}

/**
 * The one page-state classifier every read path uses (plain fetch veto, rendered/markdown
 * read, snapshot read): {@link classifyCrawlBody} with the fetch layer's HTTP status and the
 * escalation ladder's blocked flag, folded into `content | blocked | app_shell | empty`.
 * Bot blocks and sign-in walls are `blocked`; soft-404s, server-error pages and bodies with
 * nothing in them are `empty`.
 */
export function classifyPageState(html: string, opts: CrawlBodyOptions = {}): PageStateVerdict {
  const envelope = classifyCrawlBody(html, opts);
  if (!envelope) return { state: "content", reason: "content" };
  const reason = `${envelope.code}${envelope.pageClass ? `:${envelope.pageClass}` : ""}`;
  const state: ReadPageState =
    envelope.pageClass === "bot-block" || envelope.pageClass === "auth-wall" ? "blocked"
      : envelope.pageClass === "app-shell" ? "app_shell"
        : envelope.code === "CHALLENGE" || envelope.code === "BLOCKED_403" || envelope.code === "BLOCKED_429" || envelope.code === "AUTH_WALL" ? "blocked"
          : envelope.code === "APP_SHELL" ? "app_shell"
            : "empty";
  return { state, reason, envelope };
}

export type CrawlWaitUntil = "load" | "domcontentloaded" | "networkidle";

/**
 * Fetch HTML for crawl, recovering SPA shells that look EMPTY under the default
 * `domcontentloaded` wait (#230 prospeo). When the caller did not pick a wait
 * strategy and the first body has **no markdown text**, retry once with `load`.
 * Soft-404 / denial bodies that already carry boilerplate markdown also classify
 * as EMPTY but must not trigger a second full escalation ladder.
 * Explicit `waitUntil` is honored as-is (no second navigation).
 */
/** Least time worth starting the EMPTY-shell `load` retry with: a second ladder. */
export const CRAWL_EMPTY_RETRY_MIN_MS = 10_000;
/**
 * A first render that took longer than this is not repeated with `load`: the time went on a
 * challenge wait or a slow navigation, and a second identical render spends it again.
 */
export const CRAWL_EMPTY_RETRY_MAX_FIRST_MS = 8_000;

/** One fetched page as the read paths see it: the body plus what the fetch layer knew. */
export interface CrawlPage {
  html: string;
  /** HTTP status of the final document, when the fetch layer reported one. */
  status?: number;
  /** The escalation ladder still judged the page blocked. */
  blocked?: boolean;
}

type CrawlFetch<P> = (url: string, opts?: { waitUntil?: CrawlWaitUntil; deadlineAt?: number | null }) => Promise<P>;

export async function fetchCrawlHtml(
  fetchHtml: CrawlFetch<string>,
  url: string,
  opts: { waitUntil?: CrawlWaitUntil; deadlineAt?: number | null; now?: () => number } = {},
): Promise<string> {
  return (await fetchCrawlPage(async (u, o) => ({ html: await fetchHtml(u, o) }), url, opts)).html;
}

/**
 * {@link fetchCrawlHtml} for a fetcher that keeps the HTTP status and the ladder's blocked
 * flag ({@link CrawlPage}), so the caller can hand both to {@link classifyPageState}.
 */
export async function fetchCrawlPage<P extends CrawlPage>(
  fetchPage: CrawlFetch<P>,
  url: string,
  opts: { waitUntil?: CrawlWaitUntil; deadlineAt?: number | null; now?: () => number } = {},
): Promise<P> {
  // One page budget for the first fetch AND the retry. Before #230 AC5 the retry ran
  // a second full escalation ladder on a fresh clock, so an empty shell behind a
  // WAF (lincoln /en/company) cost two ladders, ~77s, before answering EMPTY.
  // null means the caller set no page clock.
  const now = opts.now ?? Date.now;
  const deadlineAt = opts.deadlineAt === null ? null : opts.deadlineAt ?? now() + crawlBudgetMs();
  const startedAt = now();
  const first = await fetchPage(url, {
    ...(opts.waitUntil ? { waitUntil: opts.waitUntil } : {}),
    deadlineAt,
  });
  if (opts.waitUntil) return first;
  // Boilerplate soft-404 / WAF pages already have markdown — do not re-fetch.
  // An app shell still carries a little markdown ("Loading...") but is not the page: render it.
  // An auth wall is never retried; a second render of a login page is the same login page.
  const problem = classifyCrawlBody(first.html, { rendered: false });
  if (problem?.code !== "APP_SHELL" && htmlToMarkdown(first.html).trim()) return first;
  if (problem?.code !== "EMPTY" && problem?.code !== "APP_SHELL") return first;
  // A bot-block page (captcha gate, denial) is empty because it is blocked, not because the
  // page has not loaded yet; `load` returns the same gate. Only a bare shell can fill in.
  if (assessBlock(first.html, first.status).reasons.some((r) => !r.startsWith("shell:"))) return first;
  // The first render already spent its time (challenge wait, slow navigation): do not repeat it.
  if (now() - startedAt > CRAWL_EMPTY_RETRY_MAX_FIRST_MS) return first;
  // Too little budget left for a second ladder: the EMPTY first body stands, and
  // the caller reports it as EMPTY rather than hanging past the deadline.
  if (deadlineAt !== null && deadlineAt - now() < CRAWL_EMPTY_RETRY_MIN_MS) return first;
  return fetchPage(url, { waitUntil: "load", deadlineAt });
}

async function fetchSiteHtml(deps: SiteToolDeps, a: ScopeArgs, url: string, metadata?: "robots" | "sitemap"): Promise<string> {
  if (a.fetchMode === "public-http-first") {
    try {
      const text = await (deps.publicHttpFetch ?? fetchPublicText)(url);
      const validMetadata = metadata && (text === "" || (metadata === "robots"
        ? /^\s*user-agent\s*:/im.test(text)
        : /<(?:urlset|sitemapindex)\b/i.test(text)));
      // HTML block heuristics treat short plaintext/XML as an empty HTML stub.
      // Parseable crawler metadata has its own shape and must bypass that heuristic.
      if (validMetadata || (!metadata && !looksBlocked(text) && htmlToMarkdown(text).length >= 80)) return text;
    } catch (error) {
      // A public-only policy failure must not fall through to a browser that can
      // reach private destinations. Ordinary fetch failures may use recovery.
      if (error instanceof UnsafePublicUrl) throw error;
    }
  }
  // Existing session-aware browser, residential and unblocker recovery are intact.
  const html = await deps.fetchHtml(url, fetchOptsOf(a));
  if (a.fetchMode === "public-http-first" && !metadata &&
      (looksBlocked(html) || !htmlToMarkdown(html).trim())) throw new Error("public research returned blocked or empty content");
  return html;
}

interface TrackingReport {
  stream: string;
  firstRun: boolean;
  baselineAt?: string;
  changes?: { new: number; changed: number; unchanged: number };
  removed?: string[];
  saved: boolean;
  note?: string;
  error?: string;
}

interface TrackingContext {
  report: TrackingReport;
  /** Map classifyChange runs against; undefined = classification is OFF
   *  (load failed / no store). {} = first run (everything "new"). */
  baseline?: Record<string, string>;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function appendNote(report: TrackingReport, key: "note" | "error", msg: string): void {
  report[key] = report[key] ? `${report[key]}; ${msg}` : msg;
}

function defaultStreamKey(seedUrl: string, intent: "markdown" | "data"): string {
  const u = new URL(seedUrl);
  return `${u.origin}${u.pathname}#${intent}`;
}

/** Resolve the stream + baseline for a track:true crawl. undefined when track is off. */
async function beginTracking(
  deps: SiteToolDeps,
  a: CrawlArgs,
  intent: "markdown" | "data",
): Promise<TrackingContext | undefined> {
  if (!a.track) return undefined;
  const stream = a.trackAs ?? defaultStreamKey(a.url, intent);
  const report: TrackingReport = { stream, firstRun: true, saved: false };
  if (a.previousHashes) {
    appendNote(report, "note", "previousHashes ignored: track=true uses the stored snapshot");
  }
  if (!deps.snapshots) {
    appendNote(report, "error", "tracking requires the database; this server is running without one");
    return { report }; // baseline undefined -> classification off
  }
  try {
    const snap = await deps.snapshots.load(deps.tenantId, stream);
    if (!snap) return { report, baseline: {} }; // genuine first run -> all "new"
    if (snap.intent !== intent) {
      appendNote(report, "note", `baseline intent '${snap.intent}' != '${intent}': baseline reset`);
      return { report, baseline: {} };
    }
    report.firstRun = false;
    if (snap.updatedAt) report.baselineAt = new Date(snap.updatedAt).toISOString();
    return { report, baseline: snap.hashes };
  } catch (err) {
    appendNote(report, "error", `snapshot load failed: ${errMsg(err)}`);
    return { report }; // unknown baseline -> classification off (NOT all-"new")
  }
}

/** Tally + removed + save. Mutates ctx.report; the crawl result is never blocked. */
async function finishTracking(
  deps: SiteToolDeps,
  ctx: TrackingContext,
  a: CrawlArgs,
  intent: "markdown" | "data",
  thisHashes: Record<string, string>,
  seenUrls: string[],
  changes: Array<string | undefined>,
): Promise<void> {
  if (ctx.baseline) {
    const tally = { new: 0, changed: 0, unchanged: 0 };
    for (const c of changes) {
      if (c === "new" || c === "changed" || c === "unchanged") tally[c]++;
    }
    ctx.report.changes = tally;
    ctx.report.removed = removedUrls(ctx.baseline, seenUrls);
  }
  if (!deps.snapshots) return; // saved stays false; error already set in beginTracking
  try {
    await deps.snapshots.save(deps.tenantId, {
      streamKey: ctx.report.stream,
      intent,
      seedUrl: a.url,
      hashes: thisHashes,
    });
    ctx.report.saved = true;
  } catch (err) {
    appendNote(ctx.report, "error", `snapshot save failed: ${errMsg(err)}`);
  }
}

/**
 * Build a robots.txt matcher when respectRobots is set, else undefined. Fetches
 * `${origin}/robots.txt` once; an unreachable robots.txt means no restriction (standard).
 */
async function buildRobots(deps: SiteToolDeps, a: ScopeArgs): Promise<RobotsFilter | undefined> {
  if (!a.respectRobots) return undefined;
  try {
    const origin = new URL(a.url).origin;
    const txt = await fetchSiteHtml(deps, a, `${origin}/robots.txt`, "robots");
    return parseRobots(txt, "hypercrawl");
  } catch {
    return undefined; // no/failed robots.txt -> allow all
  }
}

/** Build traverse() deps from the injected fetch, applying link scope + sitemap seeding + robots. */
function traverseDeps(deps: SiteToolDeps, a: ScopeArgs, robots?: RobotsFilter): TraverseDeps {
  const scope = {
    ...(a.sameOrigin !== undefined ? { sameOrigin: a.sameOrigin } : {}),
    ...(a.includePaths ? { includePaths: a.includePaths } : {}),
    ...(a.excludePaths ? { excludePaths: a.excludePaths } : {}),
  };
  // A discovered/seeded URL passes only if robots allows its pathname (when respectRobots).
  const robotsOk = (u: string): boolean => {
    if (!robots) return true;
    try {
      // Match against the path AND query string: the robots spec (and parseRobots's
      // contract) matches the full URL path, so a `$`-anchored rule (`/*.pdf$`) must not
      // match a `?query` URL and a query-targeting Disallow (`/*?`) must. Stripping the
      // query would both over-block (`/x.pdf?v=1`) and under-block (query-only rules).
      const parsed = new URL(u);
      return robots(parsed.pathname + parsed.search);
    } catch {
      return true;
    }
  };
  return {
    fetchPage: (url) => fetchSiteHtml(deps, a, url),
    discoverLinks: (html, base) => extractLinks(html, base, scope).filter(robotsOk),
    seedUrls: async (seed) => {
      // Apply the same scope to sitemap entries as to on-page links: wrap each in a
      // one-anchor doc and reuse extractLinks so include/exclude globs + same-origin
      // are honored identically (a scope-rejected sitemap URL yields []).
      const inScope = (u: string): boolean => extractLinks(`<a href="${u}"></a>`, seed, scope).length > 0;
      try {
        const origin = new URL(seed).origin;
        const root = parseSitemap(await fetchSiteHtml(deps, a, `${origin}/sitemap.xml`, "sitemap"));
        const collected = [...root.urls];
        // One level of sitemap-index recursion: a sitemapindex points at child sitemaps
        // rather than pages, so fetch each child and merge its URLs (bounded so a huge
        // index can't fan out unboundedly). A child that fails to fetch is skipped.
        const MAX_CHILDREN = 25;
        for (const child of root.sitemaps.slice(0, MAX_CHILDREN)) {
          try {
            collected.push(...parseSitemap(await fetchSiteHtml(deps, a, child, "sitemap")).urls);
          } catch {
            // unreachable child sitemap -> skip
          }
        }
        return collected.filter((u) => inScope(u) && robotsOk(u));
      } catch {
        return []; // no/failed sitemap -> BFS-only discovery
      }
    },
  };
}

function traverseOpts(a: ScopeArgs): { maxPages?: number; maxDepth?: number; concurrency?: number } {
  return {
    ...(a.maxPages !== undefined ? { maxPages: a.maxPages } : {}),
    ...(a.maxDepth !== undefined ? { maxDepth: a.maxDepth } : {}),
    ...(a.concurrency !== undefined ? { concurrency: a.concurrency } : {}),
  };
}

/** Register the multi-page traversal tools (hypercrawl_map + hypercrawl_crawl_site). */
export function registerSiteTools(server: McpServer, deps: SiteToolDeps): void {
  const serpRelevanceJudge = deps.serpRelevanceJudge ?? createSerpRelevanceJudgeFromEnv(process.env);
  server.registerTool(
    "hypercrawl_map",
    {
      description:
        "Fast multi-page URL discovery for a domain: seeds from /sitemap.xml, then BFS-follows " +
        "on-page links, scoped same-origin by default (override with sameOrigin/includePaths/" +
        "excludePaths and bounded by maxPages/maxDepth). Returns the URL inventory only — no " +
        "content. Threads backend/headless (and the session/proxy the server is configured with) " +
        "so it can map authed sites. Returns { urls, count, stoppedReason }.",
      inputSchema: scopeShape,
    },
    async (a: ScopeArgs) => {
      // TMN-1813 AC 2/4: a caller cannot tell "the seed serves a challenge"
      // apart from "the site is empty" from traverse's raw output — both come
      // back as {urls: []}. traverse itself catches fetchPage failures and
      // records them as visited entries with ok:false, so the top-level try
      // below only catches URL/config throws; the seed-failure check after
      // traverse turns the audit's actual failure mode into the envelope.
      try {
        const robots = await buildRobots(deps, a);
        const htmlByUrl = new Map<string, string>();
        const tdeps: TraverseDeps = {
          ...traverseDeps(deps, a, robots),
          onVisit: (url, html) => htmlByUrl.set(url, html),
        };
        const r = await traverse(a.url, tdeps, traverseOpts(a));
        // `urls` is the admitted frontier (not fetched-successfully URLs), so an
        // all-fail run still lists the seed there. `visited.some(v => v.ok)` is
        // the honest "did anything come back" signal.
        const seedVisit = r.visited.find((v) => v.url === a.url);
        const anyOk = r.visited.some((v) => v.ok);
        if (!anyOk && seedVisit && !seedVisit.ok) {
          const envelope = classifyCrawlError(new Error(seedVisit.error ?? "seed URL fetch failed"));
          return { content: [{ type: "text" as const, text: JSON.stringify({ url: a.url, blocked: true, ...envelope }, null, 2) }] };
        }
        if (seedVisit?.ok) {
          const envelope = classifyCrawlBody(htmlByUrl.get(a.url) ?? "");
          // A challenge at the requested URL is always a failed map. An empty
          // seed can still be a useful sitemap-only site when traversal found
          // usable content at another admitted URL.
          const hasUsableBody = [...htmlByUrl.values()].some((html) => !classifyCrawlBody(html));
          if (envelope && (envelope.code !== "EMPTY" || !hasUsableBody)) {
            return { content: [{ type: "text" as const, text: JSON.stringify({ url: a.url, blocked: true, ...envelope }, null, 2) }] };
          }
        }
        await deps.registry.recordRequest(deps.tenantId, new URL(a.url).hostname, "ok");
        return {
          content: [
            { type: "text" as const, text: JSON.stringify({ urls: r.urls, count: r.urls.length, stoppedReason: r.stoppedReason }, null, 2) },
          ],
        };
      } catch (err) {
        const envelope = classifyCrawlError(err);
        return { content: [{ type: "text" as const, text: JSON.stringify({ url: a.url, blocked: true, ...envelope }, null, 2) }] };
      }
    },
  );

  server.registerTool(
    "hypercrawl_crawl_site",
    {
      description:
        'Crawl a whole site: discovers URLs like hypercrawl_crawl {mode:"map"}, then processes each crawled page ' +
        "by `intent`. intent='markdown' (default) returns each page's LLM-ready markdown (rendered " +
        "from the page already fetched during discovery — no second fetch). intent='data' runs the " +
        "full acquire() ladder per page (API replay/hydration → learned tool → DOM agent → SoM → " +
        "vision → specialist) to extract structured data, bounded by an AGGREGATE budget across the " +
        "whole crawl (maxUsd / maxSlotSeconds are totals, not per-page) plus maxPages/maxDepth; pass " +
        "`needle` to steer extraction. fetchMode='public-http-first' tries anonymous, bounded " +
        "HTTP for public research before browser/proxy recovery; browser remains the default. " +
        'Same scope + auth threading as hypercrawl_crawl {mode:"map"}. Per-page ' +
        "failures are isolated (ok:false), never fatal. CHANGE TRACKING (both intents): pass " +
        "`previousHashes` (a prior crawl's {url:hash} map) and each page is classified " +
        "new/unchanged/changed and a top-level `removed` lists URLs gone since; every page carries " +
        "a `contentHash` (markdown) or `dataHash` (data — canonical-JSON hash of its extracted " +
        "data) to store for next time. STATEFUL TRACKING: pass track=true and the server keeps " +
        "the hash map per stream (trackAs names the stream; default = seed origin+path+'#'+intent): " +
        "the crawl auto-compares to the stored baseline, returns a `tracking` summary ({stream, " +
        "firstRun, changes, removed, saved, note?, error?}), and saves the new baseline. track " +
        "overrides previousHashes. Tracking failures never fail the crawl — they surface in " +
        "tracking.error. Returns { pages, count, stoppedReason, removed?, tracking? }.",
      inputSchema: crawlShape,
    },
    async (a: CrawlArgs) => {
      // TMN-1813 AC 2/4: same top-level envelope as hypercrawl_map above. The
      // per-page ok/error fields already isolate individual failures; this
      // catches the seed-URL and orchestration failures that used to arrive as
      // untyped MCP errors.
      try {
      const host = new URL(a.url).hostname;
      const robots = await buildRobots(deps, a);
      if ((a.intent ?? "markdown") === "data" && deps.runAcquire) {
        const out = await crawlData(deps, a, robots);
        await deps.registry.recordRequest(deps.tenantId, host, "ok");
        return { content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }] };
      }
      // markdown intent: capture each page's HTML during traversal so we render markdown
      // from the pages we already crawled — no second fetch. Pages are the ones actually
      // visited (bounded by maxPages/maxDepth/time), not every discovered-but-uncrawled URL.
      const tracking = await beginTracking(deps, a, "markdown");
      // Classification source: managed baseline under track, else the caller's map.
      const baseline = tracking ? tracking.baseline : a.previousHashes;
      const htmlByUrl = new Map<string, string>();
      const tdeps: TraverseDeps = { ...traverseDeps(deps, a, robots), onVisit: (u, html) => htmlByUrl.set(u, html) };
      const r = await traverse(a.url, tdeps, traverseOpts(a));
      // TMN-1813 AC 4: per-page errors carry the machine-readable envelope
      // alongside the existing `error` string. Backward-compatible — existing
      // callers reading only {ok, error} still work.
      const pages: { url: string; markdown?: string; ok: boolean; error?: string; code?: string; retryable?: boolean; contentHash?: string; change?: string }[] = r.visited.map(
        (v) => {
          if (!v.ok) {
            const env = classifyCrawlError(new Error(v.error ?? "fetch failed"));
            return { url: v.url, ok: false, error: v.error, code: env.code, retryable: env.retryable };
          }
          const html = htmlByUrl.get(v.url) ?? "";
          const env = classifyCrawlBody(html, { url: v.url });
          if (env) return { url: v.url, ok: false, ...env };
          const markdown = htmlToMarkdown(html);
          const hash = contentHash(markdown);
          const change = classifyChange(v.url, hash, baseline);
          return { url: v.url, markdown, ok: true, contentHash: hash, ...(change ? { change } : {}) };
        },
      );
      const seen = pages.filter((p) => p.ok).map((p) => p.url);
      if (tracking) {
        const thisHashes = Object.fromEntries(
          pages.filter((p) => p.ok && p.contentHash).map((p) => [p.url, p.contentHash!]),
        );
        await finishTracking(deps, tracking, a, "markdown", thisHashes, seen, pages.map((p) => p.change));
      }
      const removed = removedUrls(a.previousHashes, seen);
      await deps.registry.recordRequest(deps.tenantId, host, "ok");
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                pages,
                count: pages.length,
                stoppedReason: r.stoppedReason,
                ...(!a.track && a.previousHashes ? { removed } : {}),
                ...(tracking ? { tracking: tracking.report } : {}),
              },
              null,
              2,
            ),
          },
        ],
      };
      } catch (err) {
        const envelope = classifyCrawlError(err);
        return { content: [{ type: "text" as const, text: JSON.stringify({ url: a.url, blocked: true, ...envelope }, null, 2) }] };
      }
    },
  );

  server.registerTool(
    "hypercrawl_search",
    {
      description:
        "Web search front door: query a search engine and return the organic results " +
        "({url,title,snippet?}). `provider` picks the first engine (default searxng when configured, " +
        "else duckduckgo; an empty or blocked engine falls back to the next, see `provider` in the reply). Pass " +
        "scrape=true to also render each result page to LLM-ready markdown (per-result failures " +
        "isolated as {error}). maxResults caps the count (default 10). HTML engines scrape via our own " +
        "fetch; searxng calls its JSON API; serper (paid Google results) runs after searxng only when " +
        "HYPERCRAWL_SERPER_API_KEY is set. Engines rate-limit " +
        "by exit IP: when a rotation pool is configured (HYPERCRAWL_PROXIES, or " +
        "HYPERCRAWL_PROXY_TEMPLATE + HYPERCRAWL_PROXY_POOL_SIZE) a blocked SERP is retried from the " +
        "next exit, up to maxAttempts (default 3, capped at the pool size). Returns " +
        "Pass a brief context hint when the query is ambiguous; it is bounded to 2000 characters and " +
        "does not change a query's site scope. Return { results, count }, plus { blocked, attempts, error } when the engine served a challenge " +
        "instead of results — an empty `results` with no `blocked` flag means the query genuinely " +
        "had no hits.",
      inputSchema: {
        query: z.string().min(1),
        context: z.string().max(2000).optional(),
        provider: z.enum(["duckduckgo", "bing", "brave", "searxng", "serper"]).optional(),
        searxngBaseUrl: z.string().url().optional(),
        maxResults: z.number().int().positive().optional(),
        maxAttempts: z.number().int().positive().optional(),
        scrape: z.boolean().optional(),
        backend: z.literal("playwright").optional(),
        headless: z.boolean().optional(),
      },
    },
    async (s: {
      query: string;
      context?: string;
      provider?: "duckduckgo" | "bing" | "brave" | "searxng" | "serper";
      searxngBaseUrl?: string;
      maxResults?: number;
      maxAttempts?: number;
      scrape?: boolean;
      backend?: "playwright";
      headless?: boolean;
    }) => {
      const measurement = new SearchMeasurement();
      const contextHint = normalizeSerpContext(s.context);
      const providerQuery = contextHint ? `${s.query} ${contextHint}` : s.query;
      const fetchOpts = {
        ...(s.backend ? { backend: s.backend } : {}),
        ...(s.headless !== undefined ? { headless: s.headless } : {}),
      };
      // Shared resolver, so the REST facade and this MCP path read the
      // SearXNG base URL identically. An explicit per-call override still wins.
      const configuredSerpOpts = serpOptsFromEnv(process.env);
      const serpOpts = {
        ...configuredSerpOpts,
        ...(s.searxngBaseUrl ? { searxngBaseUrl: s.searxngBaseUrl } : {}),
      };
      // The same ladder the REST facade walks: a configured SearXNG node first (our
      // own node, which public-engine rate limits do not reach), then the public
      // engines. An explicit provider is tried first and the rest stay behind it,
      // so a challenged engine no longer ends the search.
      const order = serpProviderOrder(s.query, {
        searxngConfigured: Boolean(serpOpts.searxngBaseUrl),
        serperConfigured: Boolean(serpOpts.serperApiKey),
        ...(s.provider ? { preferred: s.provider } : {}),
      });
      let provider = getSerpProvider(order[0]!)!; // enum-constrained -> always defined
      let searchUrl: string;
      try {
        searchUrl = provider.searchUrl(providerQuery, serpOpts);
      } catch (err) {
        // An explicit searxng with no configured base URL fails loudly rather than
        // answering from another engine.
        measurement.attempt(provider.id, "unconfigured");
        return { content: [{ type: "text" as const, text: JSON.stringify({
          results: [],
          count: 0,
          ...measurement.snapshot(),
          error: err instanceof Error ? err.message : String(err),
        }, null, 2) }] };
      }
      // Engines rate-limit by exit IP, so a block is usually not a property of the query —
      // the same query succeeds from a different exit. Each retry re-enters fetchRenderedHtml,
      // which pulls the next member of the HYPERCRAWL_PROXIES / HYPERCRAWL_PROXY_TEMPLATE
      // rotation pool, so attempt N+1 leaves from a different IP than attempt N. Without a
      // pool configured the retries are same-IP and mostly futile, so cap attempts at 1.
      const poolSize = envProxyPoolUrls(process.env).length;
      const maxAttempts = poolSize > 1 ? Math.min(s.maxAttempts ?? 3, poolSize) : 1;
      // Only the first engine is retried across exits; a fallback engine gets one
      // attempt, as on the REST ladder. Every attempt runs on a clock: a challenged
      // engine used to spend ~45 s per attempt in the browser escalation.
      const plan = order.flatMap((id, rank) => Array<string>(rank === 0 ? maxAttempts : 1).fill(id));
      const budget = searchBudgetFromEnv(process.env);
      const deadline = performance.now() + budget.totalMs;
      const failures: string[] = [];
      const untried: string[] = [];
      const challenged = new Map<string, number>();
      const offTopic = new Set<string>();
      const degraded = new Set<string>();
      const honestlyEmpty = new Set<string>();
      const done = new Set<string>(); // engines that failed outright; skip their other attempts
      let transportError: unknown;
      let poolCoolingDown = false;
      let answeredBy: string | undefined;
      let topicRecovery: { provider: "searxng"; addedCount: number } | undefined;
      let body = "";
      let hits: SerpResult[] = [];
      let blocked = false;
      let attempts = 0;
      // `site:linkedin.com/in` and `/company` have a better source than a proxied engine: LinkedIn's
      // own search on the person's Mac. It spends their account's attention, so our free SearXNG
      // node still goes first. A caller who named an engine gets that engine.
      let linkedIn = s.provider || contextHint ? undefined : linkedInSiteQuery(s.query);
      for (const id of plan) {
        if (done.has(id)) continue;
        if (linkedIn && deps.linkedInSearch && id !== "searxng") {
          const { kind, keywords } = linkedIn;
          linkedIn = undefined; // once per search
          const started = performance.now();
          try {
            const found = await measurement.measure("provider", () =>
              deps.linkedInSearch!(kind, keywords, Math.max(1, Math.min(LINKEDIN_SEARCH_MS, deadline - performance.now()))));
            hits = rankRelevantSerpResults(s.query, found.results).slice(0, s.maxResults ?? 10);
            measurement.attempt("linkedin", hits.length > 0 ? "results" : "empty", started, found.results.length, hits.length);
          } catch {
            measurement.attempt("linkedin", "transport_error", started); // not set up, off, or resting: the engines follow
          }
          if (hits.length > 0) {
            answeredBy = "linkedin";
            searchUrl = "https://www.linkedin.com/search/";
            break;
          }
        }
        const next = getSerpProvider(id)!;
        const sliceMs = Math.min(budget.perEngineMs, deadline - performance.now());
        if ((poolCoolingDown && !next.json && !next.publicSearchUrl) || sliceMs <= 0) {
          done.add(id);
          untried.push(id);
          measurement.attempt(id, "untried");
          continue;
        }
        provider = next;
        searchUrl = provider.searchUrl(providerQuery, serpOpts);
        attempts += 1;
        const attemptStarted = performance.now();
        // JSON providers (searxng) use a raw HTTP GET — a browser render would mangle the JSON.
        let fetchBlocked = false;
        try {
          body = await measurement.measure("provider", () => withDeadline((async () => {
            if (provider.json) {
              const init = { ...(provider.request?.(providerQuery, serpOpts) ?? {}),
                ...(provider.id === "searxng" ? { redirect: "error" as const } : {}) };
              return (deps.httpFetch ?? ((u: string, i?: RequestInit) =>
                serpHttpFetch(serpOpts, configuredSerpOpts)(u, { ...i, signal: AbortSignal.timeout(sliceMs) }).then((r) => {
                  if (r.ok === false) throw new Error(`SERP HTTP ${r.status}`);
                  return r.text();
                })))(searchUrl, init);
            }
            const anonymous = await tryPublicSerp(provider, providerQuery, sliceMs, s.query, attempt => measurement.publicAttempt(attempt));
            if (anonymous !== undefined) return anonymous;
            if (poolCoolingDown) throw new Error("No healthy proxy available; configured proxy pool is cooling down");
            const remaining = sliceMs - (performance.now() - attemptStarted);
            if (remaining <= 0) throw new Error("provider budget exhausted before browser fallback");
            if (deps.fetchPage) {
              const page = await deps.fetchPage(searchUrl, { ...fetchOpts, timeoutMs: remaining });
              fetchBlocked = page.blocked;
              return page.html;
            }
            return deps.fetchHtml(searchUrl, { ...fetchOpts, timeoutMs: remaining });
          })(), sliceMs, id));
        } catch (err) {
          if (provider.id === "searxng") recordSearxngAttempt({
            configuredBaseUrl: configuredSerpOpts.searxngBaseUrl,
            requestedBaseUrl: serpOpts.searxngBaseUrl,
          });
          const message = err instanceof Error ? err.message : String(err);
          failures.push(`${id}: ${message}`);
          done.add(id);
          // Pool exhaustion must preserve the structured blocked search contract.
          // No exit is usable until cooldown ends, so another retry cannot help.
          if (message !== "No healthy proxy available; configured proxy pool is cooling down") {
            measurement.attempt(provider.id, "transport_error", attemptStarted);
            transportError = err; // a dead or hanging engine: move down the ladder
            continue;
          }
          measurement.attempt(provider.id, "cooldown", attemptStarted);
          poolCoolingDown = true;
          continue;
        }
        if (provider.id === "searxng" && !validSearxngResponse(body)) {
          recordSearxngAttempt({ configuredBaseUrl: configuredSerpOpts.searxngBaseUrl,
            requestedBaseUrl: serpOpts.searxngBaseUrl, body });
          failures.push("searxng: invalid JSON response or result rows");
          done.add(id);
          measurement.attempt(id, "blocked", attemptStarted, 0, 0);
          continue;
        }
        const { parsed, scoped, relevant, contextual, rejectedRelevance } = measurement.measureSync("filter", () => {
          const parsed = provider.parse(body, searchUrl);
          const scoped = enforceSiteOperator(s.query, parsed);
          const relevant = rankRelevantSerpResults(s.query, scoped.results);
          const contextual = relevant.length === 0 && !scoped.ignored
            ? rankContextualSerpResults(s.query, scoped.results, contextHint)
            : [];
          return {
            parsed,
            scoped,
            relevant,
            contextual,
            rejectedRelevance: scoped.ignored ||
              (scoped.results.length > 0 && relevant.length === 0 && contextual.length === 0),
          };
        });
        hits = (relevant.length > 0 ? relevant : contextual).slice(0, s.maxResults ?? 10);
        if (hits.length > 0 && serpRelevanceJudge) {
          const relevance = await serpRelevanceJudge.assess(s.query, hits);
          ledgerSpend(deps.recordSpend, "serp_judge", deps.tenantId, relevance.costUsd);
          if (shouldRetryForJev(relevance)) hits = [];
        }
        const acceptedCount = hits.length;
        if (rejectedRelevance) (serpResultsDegraded(s.query, scoped.results) ? degraded : offTopic).add(id);
        // A genuine empty answer needs no proxy retry, but another configured engine
        // can still have results. Only a completed, entirely empty ladder establishes
        // no hits; a single engine's silence must not end the search.
        // json: a JSON provider's honest empty answer is `{"results":[]}`, far
        // under the size floor serpLooksBlocked applies to HTML engines.
        blocked = rejectedRelevance || fetchBlocked || serpLooksBlocked(body, hits, { json: provider.json });
        if (provider.id === "searxng") recordSearxngAttempt({
          configuredBaseUrl: configuredSerpOpts.searxngBaseUrl,
          requestedBaseUrl: serpOpts.searxngBaseUrl, body, accepted: !blocked,
        });
        measurement.attempt(
          provider.id,
          rejectedRelevance ? "off_topic" : blocked ? "blocked" : hits.length > 0 ? "results" : "empty",
          attemptStarted,
          parsed.length,
          acceptedCount,
        );
        if (blocked) hits = [];
        if (!blocked && hits.length === 0) {
          honestlyEmpty.add(id);
          done.add(id); // Skip this engine's remaining proxy attempts.
          continue;
        }
        if (!blocked) {
          if (!contextHint && provider.id === "searxng" && relevant.length > 0) {
            const recovered = await recoverSerpTopic(s.query, relevant, Math.min(budget.perEngineMs, deadline - performance.now()), measurement,
              (query, signal) => {
                const url = provider.searchUrl(query, serpOpts);
                return (deps.httpFetch ?? ((u: string, init?: RequestInit) => serpHttpFetch(serpOpts, configuredSerpOpts)(u, init).then(r => {
                  if (r.ok === false) throw new Error("SearXNG recovery unavailable");
                  return r.text();
                })))(url, { signal, redirect: "error" });
              }, result => recordSearxngAttempt({ configuredBaseUrl: configuredSerpOpts.searxngBaseUrl,
                requestedBaseUrl: serpOpts.searxngBaseUrl, ...result }));
            hits = recovered.results.slice(0, s.maxResults ?? 10);
            if (recovered.addedCount > 0) topicRecovery = { provider: "searxng", addedCount: recovered.addedCount };
          }
          answeredBy = id;
          break;
        }
        if (!rejectedRelevance) challenged.set(id, (challenged.get(id) ?? 0) + 1);
      }
      if (!answeredBy && honestlyEmpty.size === order.length && untried.length === 0) {
        answeredBy = [...honestlyEmpty].at(-1);
      }
      blocked = !answeredBy;
      for (const id of order) {
        const n = challenged.get(id) ?? 0;
        if (n > 0) failures.push(describeChallenge(id, n, poolSize));
        else if (degraded.has(id)) failures.push(`${id} returned first-word-only results, likely throttling this exit`);
        else if (offTopic.has(id)) failures.push(`${id} returned off-topic results for this query`);
      }
      if (untried.length > 0) {
        const why = poolCoolingDown ? "proxy pool cooling down" : `search budget of ${budget.totalMs}ms spent`;
        failures.push(`not tried (${why}): ${untried.join(", ")}`);
      }
      if (blocked && honestlyEmpty.size === 0 && challenged.size + offTopic.size + degraded.size === 0 && !poolCoolingDown && transportError !== undefined) {
        // Nothing refused us; every engine failed to answer at all. Keep that loud.
        throw new Error(`search failed on every provider: ${failures.join("; ")}`);
      }
      const results: { url: string; title: string; snippet?: string; markdown?: string; error?: string }[] = [];
      for (const hit of hits) {
        if (!s.scrape) {
          results.push(hit);
          continue;
        }
        try {
          const markdown = await measurement.measure("capture", async () => {
            const html = await deps.fetchHtml(hit.url, fetchOpts);
            return htmlToMarkdown(html);
          });
          results.push({ ...hit, markdown });
        } catch (err) {
          results.push({ ...hit, error: err instanceof Error ? err.message : String(err) });
        }
      }
      await measurement.measure("record", () =>
        deps.registry.recordRequest(deps.tenantId, new URL(searchUrl).hostname, blocked ? "blocked" : "ok"),
      );
      // Surface the block instead of returning a bare empty list: an interstitial and a
      // zero-hit query are the same `{results: [], count: 0}` to a caller, and silently
      // conflating them makes a rate-limited run look like an exhaustively-searched one.
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                results,
                count: results.length,
                ...(answeredBy ? { provider: answeredBy } : {}),
                ...(topicRecovery ? { topicRecovery } : {}),
                ...measurement.snapshot(),
                ...(blocked
                  ? {
                      blocked: true,
                      attempts,
                      error: failures.join("; ") + (serpOpts.searxngBaseUrl
                        ? ""
                        : ". Set HYPERCRAWL_SEARXNG_URL to add a self-hosted SearXNG node, which public engines cannot rate-limit."),
                    }
                  : {}),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}

/**
 * Say what the rotation pool actually did. The old message told every caller to
 * "configure a rotation pool", even on a server whose 4-exit pool had just been
 * walked; a fix that is already in place sends the operator hunting.
 */
function describeChallenge(id: string, challenged: number, poolSize: number): string {
  const base = `${id} returned a challenge/interstitial instead of results on ${challenged} attempt(s)`;
  if (poolSize > 1) return `${base}, each from a different exit: ${challenged} of the pool's ${poolSize} exits were challenged`;
  if (poolSize === 1) return `${base}; only one proxy exit is configured, so there was no other exit to retry from`;
  return `${base}; no rotation pool is configured (HYPERCRAWL_PROXIES, or HYPERCRAWL_PROXY_TEMPLATE + HYPERCRAWL_PROXY_POOL_SIZE), so retries would leave from the same IP`;
}

interface DataPage {
  url: string;
  data?: unknown;
  markdown?: string;
  via: string;
  ok: boolean;
  error?: string;
  /** sha256 of the canonical JSON of `data` (present only when data was extracted). */
  dataHash?: string;
  change?: string;
}

/**
 * Run the acquire() ladder on each crawled page under one AGGREGATE budget. maxUsd /
 * maxSlotSeconds are the totals for the whole crawl: each page gets the remaining budget,
 * and the crawl halts (loud stoppedReason) the moment a total is exhausted — so a big
 * site can't run the full escalating ladder unbounded. Requires deps.runAcquire.
 */
async function crawlData(
  deps: SiteToolDeps,
  a: CrawlArgs,
  robots?: RobotsFilter,
): Promise<{ pages: DataPage[]; count: number; stoppedReason: string; removed?: string[]; tracking?: TrackingReport }> {
  const tracking = await beginTracking(deps, a, "data");
  // Classification source: managed baseline under track, else the caller's map.
  const baseline = tracking ? tracking.baseline : a.previousHashes;
  const runAcquire = deps.runAcquire!;
  const fetchOpts = fetchOptsOf(a);
  const r = await traverse(a.url, traverseDeps(deps, a, robots), traverseOpts(a));
  const crawled = r.visited.filter((v) => v.ok).map((v) => v.url);
  const pages: DataPage[] = [];
  let spentUsd = 0;
  let spentSlot = 0;
  let stoppedReason: string = r.stoppedReason;
  for (const url of crawled) {
    if (a.maxUsd !== undefined && spentUsd >= a.maxUsd) { stoppedReason = "max_usd"; break; }
    if (a.maxSlotSeconds !== undefined && spentSlot >= a.maxSlotSeconds) { stoppedReason = "max_slot_seconds"; break; }
    const o = await runAcquire(url, {
      ...(a.needle !== undefined ? { needle: a.needle } : {}),
      ...(a.maxUsd !== undefined ? { maxUsd: a.maxUsd - spentUsd } : {}),
      ...(a.maxSlotSeconds !== undefined ? { maxSlotSeconds: a.maxSlotSeconds - spentSlot } : {}),
      ...fetchOpts,
    });
    spentUsd += o.costUsd ?? 0;
    spentSlot += o.slotSeconds ?? 0;
    let hash: string | undefined;
    if (!o.blocked && o.data !== undefined) {
      try {
        hash = dataHash(o.data);
      } catch {
        hash = undefined; // non-serializable payload -> untracked, not fatal
      }
    }
    const change = hash ? classifyChange(url, hash, baseline) : undefined;
    pages.push({
      url,
      ...(o.data !== undefined ? { data: o.data } : {}),
      ...(o.markdown !== undefined ? { markdown: o.markdown } : {}),
      via: o.via ?? "none",
      ok: !o.blocked,
      ...(o.blocked && o.reason ? { error: o.reason } : {}),
      ...(hash ? { dataHash: hash } : {}),
      ...(change ? { change } : {}),
    });
  }
  // Seen = every page TRAVERSAL reached (`crawled`), not just the subset the
  // aggregate budget let us extract. A discovered page whose extraction failed —
  // or that the maxUsd/maxSlotSeconds budget stopped us from extracting at all —
  // still exists, so it is seen, not removed. (Deriving `seen` from `pages` would
  // drop budget-skipped URLs and falsely report them removed.) Mirrors the
  // markdown path, where `seen` is likewise the full ok-traversal set.
  const seen = crawled;
  if (tracking) {
    const thisHashes = Object.fromEntries(
      pages.filter((p) => p.dataHash).map((p) => [p.url, p.dataHash!]),
    );
    await finishTracking(deps, tracking, a, "data", thisHashes, seen, pages.map((p) => p.change));
  }
  const removed = removedUrls(a.previousHashes, seen);
  return {
    pages,
    count: pages.length,
    stoppedReason,
    ...(!a.track && a.previousHashes ? { removed } : {}),
    ...(tracking ? { tracking: tracking.report } : {}),
  };
}
