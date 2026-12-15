/**
 * Block-triggered residential escalation.
 *
 * Most front ends load fine from a direct (datacenter) IP, so routing everything
 * through pay-per-GB residential is wasteful. Instead: fetch direct first, then retry
 * once through a residential proxy when the response is blocked or the direct browser
 * navigation fails. This keeps residential bandwidth spent on the hard tail while the
 * common case stays free and fast.
 *
 * The residential proxy is just an HTTP-proxy URL (vendor-agnostic) — e.g. Apify
 * residential `http://groups-RESIDENTIAL,country-US:<pw>@proxy.apify.com:8000`, set via
 * the `residentialProxy` option or the `HYPERCRAWL_RESIDENTIAL_PROXY` env. Note: a
 * residential IP defeats IP-reputation blocks, but NOT deep anti-bot (TLS/behavioral/
 * JS-challenge) sites like IMDb — those need a managed unblocker, a separate concern.
 */

import { admitIpRoyalProxy, requiresIpRoyalProxy } from "./iproyal-budget.js";
import { runWithProxyWorkload, setProxyReason } from "./proxy-usage.js";
import { detectCaptcha } from "./captcha.js";
import { load } from "./cheerio.js";
import { shouldBypassProxy } from "./proxy.js";
import { isDocumentHtml } from "./documents/html.js";
import { classifyPage, type PageClass } from "./page-class.js";

/*
 * Block detection.
 *
 * A page is "blocked" when an anti-bot layer answered instead of the origin. The old
 * detector substring-matched words like `captcha`, `datadome` or `access denied`
 * anywhere in the raw HTML, scripts included, so ordinary pages carrying a reCAPTCHA
 * badge or a DataDome tag escalated to metered proxies and were reported BLOCKED.
 *
 * Signals now come in four strengths:
 *
 * 1. HTTP status (403/429/503/999) blocks on its own.
 * 2. Structural signals block on their own: markup only a challenge or denial page
 *    carries (Cloudflare challenge-platform paths and `_cf_chl_opt`, the PerimeterX
 *    `#px-captcha` element, a DataDome captcha-delivery iframe, an Imperva incident
 *    iframe, Akamai's "Reference #" denial line, a LinkedIn authwall form).
 * 3. Challenge phrases ("checking your browser", "pardon our interruption", ...) read
 *    from the title, h1 and visible text (script/style/noscript/template removed)
 *    block unless the page also carries rich readable content.
 * 4. Weak phrases ("captcha", "access denied", "are you a human") block only on a
 *    thin page with no origin evidence at all. Vendor challenge scripts and
 *    meta-refresh interstitials need thin content.
 *
 * Phrase signals (3, 4) are read as USE, not MENTION: text inside quotation marks,
 * `<q>`, `<blockquote>`, `<code>`, `<pre>`, `<kbd>` and `<samp>` is a page talking
 * about a challenge ("If you see “Just a moment...”, ..."), so it is masked before
 * matching. And they, plus vendor scripts and meta refresh, are ignored on a page
 * that shows ORIGIN STRUCTURE: vendor interstitials are flat, single-purpose
 * documents, while an origin page carries site landmarks (header/nav/main/article/
 * aside/footer), navigation links and publisher metadata (Open Graph, JSON-LD,
 * canonical). Any one of those kinds of evidence makes an origin page (originScore).
 *
 * One phrase signal survives origin structure: a refusal addressed to the visitor
 * ("your request was blocked", "you have been blocked", "access ... denied") next to
 * a support reference ("Reference ID", "Ray ID", "incident ID", "support ID"). That
 * pair is what every denial page shows, including branded soft blocks served with
 * HTTP 200 inside the full site template.
 *
 * The contentless-shell heuristics (empty-title SPA shells, tiny stubs) are unchanged.
 * HYPERCRAWL_BLOCK_DETECTION=legacy restores the old substring detector for a release.
 */

/** HTTP statuses that mean a WAF or the origin refused the request (999: LinkedIn). */
const BLOCK_STATUSES = new Set([403, 429, 503, 999]);

/** Visible text below this many characters is "thin": weak markers may decide. */
const THIN_TEXT_CHARS = 500;
/** Visible text at or above this many characters is "rich": text markers alone never block. */
const RICH_TEXT_CHARS = 1500;
/** A title/h1 longer than this is a headline, not a challenge banner. */
const SHORT_HEADING_CHARS = 80;

/** The pre-W2 substring markers, kept for HYPERCRAWL_BLOCK_DETECTION=legacy. */
const LEGACY_BLOCK_MARKERS = [
  "just a moment",
  "enable javascript and cookies",
  "checking your browser",
  // NOT `/cdn-cgi/challenge-platform/scripts/jsd/`, which Bot Management injects into
  // ordinary successful pages (Graco / #230).
  "/cdn-cgi/challenge-platform/h/",
  "/cdn-cgi/challenge-platform/orchestrate/",
  "cf-browser-verification",
  "cf-challenge-running",
  "pardon our interruption",
  "px-captcha",
  "access denied",
  "you don't have permission to access",
  "request unsuccessful. incapsula",
  "datadome",
  "gokuprops",
  "awswafcookie",
  "captcha",
  "are you a human",
  "enable js and cookies",
  "enable javascript to continue",
  "authwall",
];

interface Signal {
  id: string;
  test: (html: string) => boolean;
}

const re = (id: string, pattern: RegExp): Signal => ({ id, test: (html) => pattern.test(html) });

/** Markup only a challenge/denial page carries. Matched on raw HTML; blocks alone. */
const STRUCTURAL_SIGNALS: Signal[] = [
  // Cloudflare challenge paths. NOT `/cdn-cgi/challenge-platform/scripts/jsd/`, the Bot
  // Management beacon on ordinary successful pages (Graco / #230).
  re("cloudflare:challenge-platform", /\/cdn-cgi\/challenge-platform\/(?:h\/|orchestrate\/)/i),
  re("cloudflare:chl-opt", /\b_cf_chl_opt\b/),
  re("cloudflare:verification", /\bcf-browser-verification\b|\bcf-challenge-running\b|\bcf-error-details\b/i),
  re("cloudflare:challenge-form", /<form\b[^>]*\b(?:id=["']challenge-form["']|action=["'][^"']*__cf_chl_)/i),
  re("cloudflare:challenge-element", /<[a-z][^>]*\b(?:id|class)=["'](?:[^"']*\s)?cf-challenge(?:["'\s])/i),
  re("perimeterx:px-captcha", /<[a-z][^>]*\bid=["']px-captcha["']/i),
  re("datadome:captcha-iframe", /<iframe\b[^>]*\bsrc=["'][^"']*captcha-delivery\.com/i),
  {
    id: "datadome:interstitial",
    test: (html) => /\bvar\s+dd\s*=\s*\{/.test(html) && /captcha-delivery\.com/i.test(html),
  },
  re("imperva:incident-iframe", /<iframe\b[^>]*\bsrc=["'][^"']*\/_incapsula_resource/i),
  re("akamai:edgesuite-error", /errors\.edgesuite\.net/i),
  re("akamai:bot-manager-challenge", /\/_sec\/cp_challenge\/|\bsec-if-cpt-container\b/i),
  re("linkedin:authwall-element", /<[a-z][^>]*\b(?:id|class)=["'](?:[^"']*\s)?authwall[\w-]*(?:["'\s])/i),
  re("linkedin:authwall-redirect", /<(?:link|meta)\b[^>]*\b(?:href|content)=["'][^"']*\/authwall\b/i),
];

/** Vendor challenge SDKs. Ordinary pages load some of these too, so they need thin content. */
const VENDOR_SCRIPT_SIGNALS: Signal[] = [
  re("awswaf:goku", /\bgokuprops\b/i),
  re("awswaf:captcha", /captcha\.awswaf\.com|\bawswafcookie\b/i),
  re("perimeterx:captcha-script", /captcha\.px-cdn\.net|captcha\.px-cloud\.net/i),
  re("imperva:resource", /\/_incapsula_resource\b/i),
  re("datadome:captcha-delivery", /captcha-delivery\.com/i),
  // Fastly Bot Management "Client Challenge": assets and scripts under /_fs-ch-<token>/.
  re("fastly:client-challenge", /\/_fs-ch-[A-Za-z0-9_-]+\//),
];

/**
 * Captcha widget SDKs. On a thin, flat page with no form of its own a widget is the
 * whole page: a captcha gate in front of the content (branded or not).
 */
const CAPTCHA_WIDGET_SCRIPT =
  /<script\b[^>]*\bsrc=["'][^"']*(?:google\.com\/recaptcha\/|recaptcha\.net\/recaptcha\/|hcaptcha\.com\/|challenges\.cloudflare\.com\/turnstile\/)/i;

/** Phrases a challenge page shows in its title or h1 (never in prose of a rich page). */
const HEADING_PHRASES = [
  "just a moment",
  "attention required",
  "one more step",
  "security check",
  "ddos-guard",
  "sucuri website firewall",
  "request rejected",
  "bot verification",
  "human verification",
  "403 forbidden",
  "client challenge",
];

/** Challenge phrases: block from title, h1 or visible text unless content is rich. */
const STRONG_PHRASES = [
  "checking your browser",
  "checking if the site connection is secure",
  "enable javascript and cookies to continue",
  "enable js and cookies",
  "verify you are human",
  "verify that you are human",
  "please verify you are a human",
  "pardon our interruption",
  "press & hold",
  "press and hold to confirm",
  "have permission to access", // Akamai "You don't have permission to access ..."
  "why have i been blocked",
  "you have been blocked",
  "access to this page has been denied",
  "incapsula incident id",
  "request unsuccessful. incapsula",
  "the requested url was rejected",
  "please complete the security check",
  "ddos protection by",
];

/** Challenge prompts worded in many ways: "please confirm that you are a real user". */
const STRONG_PATTERNS: Array<{ id: string; pattern: RegExp }> = [
  {
    id: "verify-real-user",
    pattern: /\b(?:verify|confirm|prove)(?: that)? you(?:'re|\u2019re| are) (?:a )?(?:real|human) (?:user|person|visitor|being)\b/,
  },
];

/** Weak phrases: only on thin pages, or in a short title/h1 of a non-rich page. */
const WEAK_PHRASES: Array<{ id: string; pattern: RegExp }> = [
  // `captcha` as a word, not the "reCAPTCHA"/"hCaptcha" brand in a badge or footer.
  { id: "captcha", pattern: /(?<![a-z-])captcha\b/ },
  { id: "access denied", pattern: /\baccess denied\b/ },
  { id: "are you a human", pattern: /\bare you a human\b/ },
  { id: "are you a robot", pattern: /\bare you a robot\b/ },
  { id: "robot or human", pattern: /\brobot or human\b/ },
  { id: "unusual traffic", pattern: /\bunusual traffic\b/ },
  { id: "request blocked", pattern: /\brequest blocked\b/ },
  { id: "too many requests", pattern: /\btoo many requests\b/ },
  { id: "enable javascript to continue", pattern: /\benable javascript to continue\b/ },
];

/**
 * Cheap pre-filter: when none of these tokens is in the raw HTML no text marker can
 * match, so the DOM parse for markers is skipped.
 */
const CANDIDATE_TOKENS = [
  "captcha", "denied", "blocked", "human", "robot", "javascript", "js and cookies", "moment",
  "checking", "permission", "incapsula", "rejected", "interruption", "verif", "security",
  "attention", "forbidden", "too many", "traffic", "one more step", "ddos", "sucuri", "hold",
  "refresh", "limited", "restricted", "gokuprops", "awswaf", "px-cdn", "px-cloud",
  "real user", "real person", "challenge", "turnstile", "_fs-ch-", "incident", "reference",
];

/** A refusal addressed to the visitor (matched on unquoted visible text). */
const DENIAL_STATEMENT =
  /\b(?:your|this) (?:request|access|ip(?: address)?|connection|visit|session|device)\b[^.!?]{0,60}?\b(?:has been|have been|was|is|were) (?:temporarily |permanently )?(?:blocked|denied|rejected|limited|restricted)\b|\byou(?:'ve| have) been (?:temporarily |permanently )?(?:blocked|denied|limited|rate[- ]limited)\b|\baccess (?:to this (?:page|site|website|resource) )?(?:has been |is |was )?(?:temporarily )?(?:denied|blocked|restricted)\b|\b(?:request|access) (?:was |has been )?(?:blocked|rejected)\b/;
/** A support reference a denial page asks the visitor to quote: an ID with a digit. */
const SUPPORT_REFERENCE =
  /\b(?:reference|ray|incident|support|event|block|transaction)(?: id| number| code| no\.?| #|#)?\s*(?:is)?\s*[:#]\s*(?=[\w.-]*\d)[\w.-]{6,}|\b(?:reference|ray|incident|support) id\s+(?=[\w.-]*\d)[\w.-]{6,}/;

/** Why a page was judged blocked (or not). */
export interface BlockAssessment {
  blocked: boolean;
  /** Signals that fired, e.g. `status:403`, `structural:perimeterx:px-captcha`, `weak:captcha`. */
  reasons: string[];
}

const norm = (s: string): string => s.replace(/\s+/g, " ").trim().toLowerCase();

function legacyMode(): boolean {
  return (process.env.HYPERCRAWL_BLOCK_DETECTION ?? "").trim().toLowerCase() === "legacy";
}

interface PageText {
  /** Title, h1s and visible text with quotations and code masked (see maskQuoted). */
  title: string;
  headings: string[];
  visible: string;
  /** Length of the visible text before masking (how much the page has to say). */
  visibleLen: number;
  /** An unquoted support reference ("Reference ID: ...", "Ray ID: ...") is shown. */
  supportReference: boolean;
  hasPasswordField: boolean;
  /** A user-facing form control (not hidden inputs): the page asks for input itself. */
  hasFormFields: boolean;
  metaRefresh: boolean;
  /** Kinds of origin-page evidence present (landmarks, navigation, publisher metadata). */
  originScore: number;
}

/** Quoted spans: a page quoting a phrase is mentioning it, not showing it. */
const QUOTED_SPAN = /"[^"]{1,200}"|\u201c[^\u201d]{1,200}\u201d|\u2018[^\u2019]{1,200}\u2019|\u00ab[^\u00bb]{1,200}\u00bb|\u201e[^\u201c\u201d]{1,200}[\u201c\u201d]/g;
const maskQuoted = (s: string): string => s.replace(QUOTED_SPAN, " \u2026 ");

const LANDMARKS = ["header", "nav", "main", "article", "aside", "footer"];

function readPageText(html: string): PageText {
  // Separate adjacent elements so text from sibling blocks does not run together
  // ("Home</a><h1>Access denied" would otherwise read "homeaccess denied").
  const $ = load(html.replace(/>(?=<)/g, "> "));
  const title = norm($("title").first().text());
  const metaRefresh = $("meta[http-equiv]")
    .toArray()
    .some((m) => ($(m).attr("http-equiv") ?? "").toLowerCase() === "refresh" &&
      /^\s*\d{1,2}(?:\.\d+)?\s*(?:[;,]|$)/.test($(m).attr("content") ?? ""));
  const hasPasswordField = $("input[type='password'], input[type='PASSWORD']").length > 0;
  const hasFormFields = $("input:not([type='hidden' i]):not([type='submit' i]):not([type='button' i]), textarea, select").length > 0;

  // Origin structure. Vendor interstitials are flat documents without site chrome or
  // publisher metadata; each kind of evidence below counts once.
  let originScore = 0;
  for (const tag of LANDMARKS) if ($(tag).length > 0) originScore++;
  const navLinks = $("a[href]").toArray().filter((a) => {
    const href = ($(a).attr("href") ?? "").trim().toLowerCase();
    return href.length > 0 && !href.startsWith("#") && !href.startsWith("javascript:");
  }).length;
  if (navLinks >= 3) originScore++;
  if ($("meta[property^='og:'], meta[name^='twitter:'], link[rel='canonical'], script[type='application/ld+json']").length > 0) {
    originScore++;
  }

  $("script, style, noscript, template, [hidden], [aria-hidden='true']").remove();
  const visibleAll = norm($("body").text());
  // Denial pages often set their reference ID in <code>; read it before code goes.
  const supportReference = SUPPORT_REFERENCE.test(maskQuoted(visibleAll));
  // Code samples and quotations talk ABOUT challenge pages.
  $("code, pre, q, blockquote, kbd, samp").remove();
  const headings = $("h1").toArray().map((h) => maskQuoted(norm($(h).text()))).filter(Boolean);
  const visible = maskQuoted(norm($("body").text()));
  return {
    title: maskQuoted(title), headings, visible, visibleLen: visibleAll.length, supportReference,
    hasPasswordField, hasFormFields, metaRefresh, originScore,
  };
}

/** Origin evidence kinds at or above which a page is the origin's, not a vendor's. */
const ORIGIN_MIN_SCORE = 1;

/**
 * Score a response for anti-bot blocking. See the module comment for the signal
 * strengths. Pure and synchronous; `status` is the HTTP status of the final document
 * when the caller knows it.
 */
export function assessBlock(html: string, status?: number): BlockAssessment {
  const reasons: string[] = [];
  if (status !== undefined && BLOCK_STATUSES.has(status)) reasons.push(`status:${status}`);

  // Code samples in docs and blog posts quote challenge markup; they are mentions.
  const markup = /<(?:code|pre)\b/i.test(html) ? html.replace(/<(code|pre)\b[\s\S]*?<\/\1\s*>/gi, " ") : html;
  for (const s of STRUCTURAL_SIGNALS) if (s.test(markup)) reasons.push(`structural:${s.id}`);

  const lower = html.toLowerCase();
  // A challenge banner as the title/h1, whatever else the page carries.
  let challengeHeading = false;
  if (CANDIDATE_TOKENS.some((t) => lower.includes(t))) {
    const page = readPageText(html);
    const visibleLen = page.visibleLen;
    const thin = visibleLen < THIN_TEXT_CHARS;
    const rich = visibleLen >= RICH_TEXT_CHARS;
    const origin = page.originScore >= ORIGIN_MIN_SCORE;
    const shortHeadings = [page.title, ...page.headings].filter(
      (h) => h.length > 0 && h.length <= SHORT_HEADING_CHARS,
    );
    challengeHeading = shortHeadings.some((h) =>
      HEADING_PHRASES.some((p) => h.includes(p)) || STRONG_PHRASES.some((p) => h.includes(p)) ||
      STRONG_PATTERNS.some((p) => p.pattern.test(h)),
    );

    // Akamai reference ids ("18.ccd50b17.1700000000.1a2b3c4"), shown as "Reference #",
    // "Reference ID" or "Incident Number" depending on the customer's block template.
    if (
      /reference\s*#\s*\d+\.[0-9a-f]+\.\d+\.[0-9a-f]+/i.test(page.visible) ||
      /\b(?:reference|incident)(?:\s*(?:#|number|no\.?|id))?\s*[:#]?\s*\d{1,3}\.[0-9a-f]{4,}\.\d{6,}\.[0-9a-f]{4,}\b/i.test(page.visible)
    ) {
      reasons.push("structural:akamai:reference");
    }

    // A refusal plus a reference to quote to support: a denial page, even one
    // rendered inside the full site template with HTTP 200. Denial messages are
    // short; a rich page listing error codes is documentation.
    if (!rich && page.supportReference && DENIAL_STATEMENT.test(page.visible)) {
      reasons.push("text:denial-with-reference");
    }

    if (!rich && !origin) {
      for (const p of HEADING_PHRASES) {
        if (shortHeadings.some((h) => h.includes(p))) reasons.push(`heading:${p}`);
      }
      for (const p of STRONG_PHRASES) {
        if (page.visible.includes(p) || shortHeadings.some((h) => h.includes(p))) reasons.push(`text:${p}`);
      }
      for (const p of STRONG_PATTERNS) {
        if (p.pattern.test(page.visible) || shortHeadings.some((h) => p.pattern.test(h))) reasons.push(`text:${p.id}`);
      }
      // Weak phrases are ordinary words; alone they decide only on a thin page with no
      // origin evidence at all (a bare "Access denied" / "Captcha" stub). A login form
      // legitimately mentions captchas and access; only stronger signals block it.
      if (!page.hasPasswordField && thin && page.originScore === 0) {
        for (const w of WEAK_PHRASES) {
          if (w.pattern.test(page.visible) || shortHeadings.some((h) => w.pattern.test(h))) {
            reasons.push(`weak:${w.id}`);
          }
        }
      }
    }

    if (thin && !origin) {
      for (const s of VENDOR_SCRIPT_SIGNALS) if (s.test(markup)) reasons.push(`vendor:${s.id}`);
      if (page.metaRefresh) reasons.push("interstitial:meta-refresh");
      if (!page.hasFormFields && page.originScore === 0 && CAPTCHA_WIDGET_SCRIPT.test(markup)) {
        reasons.push("vendor:captcha-gate");
      }
    }
  }

  if (reasons.length === 0) {
    const shell = contentlessShell(html, lower, !challengeHeading);
    if (shell) reasons.push(`shell:${shell}`);
  }
  return { blocked: reasons.length > 0, reasons };
}

/**
 * Contentless shells: empty-title SPA chrome and tiny stubs with no heading, article,
 * hydration payload or readable paragraph. Returns the rule that fired, or null.
 */
function contentlessShell(html: string, lower: string, trustPublisherMeta = false): string | null {
  // Empty-title SPA/chrome shells (Kennametal-class): tens of KB of markup with
  // `<title></title>` and almost no readable copy. Treating them as success
  // short-circuits residential + unblocker, then soft-404 EMPTY downstream (#230).
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const titleInner = titleMatch?.[1];
  if (titleInner !== undefined && html.length >= 5000) {
    const titleText = titleInner.replace(/\s+/g, " ").trim();
    if (titleText.length === 0) {
      const $ = load(html);
      $("script, style, template, noscript, [hidden], [aria-hidden='true']").remove();
      const readable = $("body").text().replace(/\s+/g, " ").trim();
      if (readable.length < 200) return "empty-title";
    }
  }

  // Short / mid chrome shells (SAIA-class ~3KB cookie walls, empty AEM shells):
  // no heading / article / hydration payload and almost no readable body text.
  // Threshold raised past 2500 so 3–8KB SPA stubs escalate instead of soft-404 EMPTY.
  if (html.length < 8000) {
    const hasContent =
      lower.includes("<h1") ||
      lower.includes("<article") ||
      lower.includes("__next_data__") ||
      lower.includes("application/ld+json") ||
      lower.includes("__nuxt__") ||
      lower.includes("__apollo_state__");
    if (!hasContent) {
      const $ = load(html);
      // A sign-in or input form (password, email, free text) is the page itself, not a
      // stub in front of it: embeds and widgets are legitimately text-light.
      if (!legacyMode() && $("input[type='password' i], input[type='email' i], textarea").length > 0) return null;
      // Publisher metadata (Open Graph / Twitter card / canonical / description) is the
      // origin describing its own page: an SPA shell awaiting client rendering, not a
      // vendor stub. Challenge pages with such metadata are caught by the markers above.
      if (trustPublisherMeta && !legacyMode() && $("meta[property^='og:' i], meta[name^='twitter:' i], meta[name='description' i], link[rel='canonical' i]").length > 0) return null;
      $("script, style, template, noscript, [hidden], [aria-hidden='true']").remove();
      const readable = $("body").text().replace(/\s+/g, " ").trim();
      // Small informational pages need not have a heading. A substantial visible
      // sentence block (a <p>, or a <div>/<span> holding its own text) is content;
      // empty markup and short "please wait" stubs are not.
      const ownText = (el: Parameters<typeof $>[0]): string =>
        $(el).contents().toArray().filter((n) => n.type === "text").map((n) => $(n).text()).join(" ").replace(/\s+/g, " ").trim();
      const readableParagraph =
        $("body p").toArray().some((p) => $(p).text().replace(/\s+/g, " ").trim().length >= 80) ||
        (!legacyMode() && $("body *").toArray().some((el) => ownText(el).length >= 80));
      if (!readableParagraph && readable.length < 150) return "thin-stub";
    }
  }
  return null;
}

function legacyLooksBlocked(html: string, status?: number): boolean {
  if (status === 403 || status === 429 || status === 503) return true;
  const lower = html.toLowerCase();
  if (LEGACY_BLOCK_MARKERS.some((m) => lower.includes(m))) return true;
  return contentlessShell(html, lower) !== null;
}

/**
 * True when the body is specifically an Akamai/edge "Access Denied" refusal
 * (not a generic Cloudflare interstitial). Used to skip the residential rung
 * when a managed unblocker is configured — residential IPs almost never clear
 * these fortresses, and a full Chromium session through the metered proxy still bills
 * multi‑MB before Bright Data (markdown) gets a turn.
 */
export function isWafAccessDenied(html: string): boolean {
  if (legacyMode()) {
    const lower = html.toLowerCase();
    return lower.includes("access denied") || lower.includes("you don't have permission to access");
  }
  return assessBlock(html).reasons.some(
    (r) => r.startsWith("structural:akamai:") || r === "weak:access denied" || r === "text:have permission to access",
  );
}

/** The block signals present in a page, for explaining a block to a router. */
export function blockMarkersIn(html: string): string[] {
  if (legacyMode()) {
    const lower = html.toLowerCase();
    return LEGACY_BLOCK_MARKERS.filter((m) => lower.includes(m));
  }
  return assessBlock(html).reasons.filter((r) => !r.startsWith("shell:"));
}

/**
 * Heuristic: does this response look like an anti-bot block rather than real content?
 * True for a blocking HTTP status, a challenge/denial page (see {@link assessBlock}),
 * or a contentless shell. Set HYPERCRAWL_BLOCK_DETECTION=legacy for the old
 * whole-document substring detector.
 */
export function looksBlocked(html: string, status?: number): boolean {
  // An extracted PDF/Office document is content, whatever words it contains.
  if (isDocumentHtml(html) && (status === undefined || status < 400)) return false;
  if (legacyMode()) return legacyLooksBlocked(html, status);
  return assessBlock(html, status).blocked;
}

/**
 * What a fetch rung may return: bare HTML (status unknown), or the HTML with the HTTP
 * status of the final document so a 403/429/503 with a normal-looking body still counts
 * as blocked.
 */
export type FetchedHtml = string | { html: string; status?: number };

function asPage(v: FetchedHtml): { html: string; status?: number } {
  return typeof v === "string" ? { html: v } : v;
}

export interface EscalateDeps {
  /** Also classify the returned page (see {@link classifyPage}) into `EscalateResult.pageClass`. */
  reportPageClass?: boolean;
  /**
   * Fetch rendered HTML, optionally through the given proxy URL. `timeoutMs` is the
   * time left before the ladder's deadline (absent when no deadline is set); an
   * implementation should cap its own navigation to it.
   */
  fetchHtml: (url: string, proxy?: string, timeoutMs?: number) => Promise<FetchedHtml>;
  /** Residential proxy URL to escalate to. Defaults to HYPERCRAWL_RESIDENTIAL_PROXY env. */
  residentialProxy?: string;
  /** Environment lookup (injectable for tests). */
  env?: NodeJS.ProcessEnv;
  /**
   * Re-fetch with visible-CAPTCHA solving enabled (drives a browser page,
   * detects the widget, and injects a solved token). Returns HTML, or null when
   * unavailable (no solver key configured, or the solve failed). Invoked ONLY
   * when the direct result is blocked AND carries a solvable captcha widget — so
   * the paid solver never fires on a plain IP-reputation or JS-challenge block.
   * Tried on the current IP before residential, since rotating the exit does not
   * remove a captcha widget. Omit to disable the rung.
   */
  captchaFetch?: (url: string, timeoutMs?: number) => Promise<FetchedHtml | null>;
  /**
   * Await politeness before EACH request the ladder sends: the direct fetch and every
   * escalation rung. The ladder can make up to four requests to the same host, and it
   * only runs past the direct fetch because that host just signalled it is unhappy,
   * so it is the case pacing exists for. Callers pass one shared throttle and do not
   * wait again before calling in, or each request would take two slots.
   */
  throttle?: { wait: (url: string) => Promise<void> };

  /**
   * Called when a rung throws. A failing rung is otherwise indistinguishable
   * from an absent one: a wrong solver key makes every blocked page try, fail,
   * and fall through silently, so the rung is dead and nothing says so.
   */
  onRungError?: (rung: EscalateVia, error: unknown) => void;
  /**
   * Tier-2 general managed unblocker. Returns HTML, or null when unavailable (no
   * provider/key configured, or the request failed). Tried after the residential
   * retry, before giving up. Omit to disable the tier.
   */
  unblockerFetch?: (url: string, timeoutMs?: number) => Promise<FetchedHtml | null>;
  /**
   * Decides whether a blocked page is worth the metered residential retry. Asked
   * only after the direct fetch failed or looked blocked, and only when a proxy is
   * configured. Return false to skip residential and go to the next tier. Hosts
   * that must stay on the residential exit (see requiresIpRoyalProxy) never ask.
   * A gate that throws keeps the residential retry, so a router outage cannot
   * take away a working tier. Omit to always retry through residential.
   */
  residentialGate?: (ctx: ResidentialGateContext) => Promise<boolean>;
  /**
   * Tier-3 per-domain specialist (e.g. LinkedIn -> Apify). Returns HTML, or null
   * when no specialist handles this domain or it's unavailable. When it returns
   * HTML it SHORT-CIRCUITS the browser entirely (those domains wall every direct
   * crawl). Omit to disable the tier.
   */
  specialistFetch?: (url: string) => Promise<string | null>;
  /**
   * Wall-clock deadline (epoch ms) for the WHOLE ladder. Without it each rung only
   * has its own timeout, so direct + residential + unblocker stack up past any
   * client's patience and the caller sees a bare hang (#230 AC5). With it, every
   * rung is told the time left and is cut off when the deadline passes; a rung that
   * would start with less than `minRungMs` left is skipped. When no tier returned
   * HTML by the deadline the ladder throws an EscalationTimeoutError naming the
   * rungs it tried and skipped.
   */
  deadlineAt?: number;
  /** Smallest time slice worth starting a rung with. Default 5000ms. */
  minRungMs?: number;
  /** Clock (injectable for tests). Default Date.now. */
  now?: () => number;
}

/** Default whole-ladder budget for one page: under the 60s ceiling #230 AC5 sets. */
export const DEFAULT_CRAWL_BUDGET_MS = 55_000;

/** Page clock when the caller sets no timeout: a page that has not answered by then is not going to. */
export const DEFAULT_PAGE_BUDGET_MS = 30_000;

/**
 * Overall per-page budget (crawl, render and escalate together) used when the caller passes
 * none: HYPERCRAWL_PAGE_BUDGET_MS, default 30s. `null` (setting 0) means no page clock.
 */
export function pageBudgetMs(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.HYPERCRAWL_PAGE_BUDGET_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_PAGE_BUDGET_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_PAGE_BUDGET_MS;
  return n === 0 ? null : Math.floor(n);
}

/**
 * The deadline (epoch ms) for one page: the caller's budget when given, else the default page
 * budget; `null` when neither applies (HYPERCRAWL_PAGE_BUDGET_MS=0 and no caller budget).
 */
export function pageDeadlineAt(
  callerBudgetMs: number | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  now: () => number = Date.now,
): number | null {
  const budget = callerBudgetMs ?? pageBudgetMs(env);
  return budget === null ? null : now() + budget;
}

/**
 * The host does not exist or refuses connections: DNS failed or the TCP connect was refused.
 * Another exit or a managed unblocker reaches the same nothing, so the ladder stops here.
 * Timeouts, resets and proxy errors are not dead hosts.
 */
export function isDeadHostError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /ERR_NAME_NOT_RESOLVED|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ERR_CONNECTION_REFUSED/i.test(message);
}

/**
 * Shortest wait for a URL scrape. A client timeout under this fails pages that
 * load given a little more time, so it is raised. Matches Firecrawl's floor.
 */
export const MIN_URL_SCRAPE_TIMEOUT_MS = 45_000;

/**
 * Longest caller timeout we will run. Codex's current MCP tool timeout is
 * 300s; past that the client is gone and the VM is still working.
 */
export const MAX_URL_SCRAPE_TIMEOUT_MS = 300_000;

/** Per-page ladder budget from HYPERCRAWL_CRAWL_BUDGET_MS, else the default. */
export function crawlBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.HYPERCRAWL_CRAWL_BUDGET_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_CRAWL_BUDGET_MS;
}

/**
 * A caller timeout for one URL scrape.
 * `null` means the caller set none: the ladder keeps each rung's own timeout.
 * A positive integer below the floor is raised to the floor. A longer one is
 * kept, up to {@link MAX_URL_SCRAPE_TIMEOUT_MS}. Anything else is invalid.
 */
export function scrapeTimeoutMs(value: unknown): number | null | "invalid" {
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) return "invalid";
  return Math.min(MAX_URL_SCRAPE_TIMEOUT_MS, Math.max(value, MIN_URL_SCRAPE_TIMEOUT_MS));
}

/**
 * The ladder ran out of time before any tier returned HTML. The message says
 * "timeout" so classifyCrawlError maps it to the TIMEOUT envelope, and names
 * which rungs ran and which were skipped so the failure is attributable.
 */
export class EscalationTimeoutError extends Error {
  constructor(
    readonly budgetMs: number,
    readonly tried: EscalateVia[],
    readonly skipped: EscalateVia[],
    readonly lastError?: string,
  ) {
    super(
      `crawl timeout: ${budgetMs}ms page budget spent with no usable HTML ` +
        `(tried: ${tried.join(", ") || "none"}; skipped for time: ${skipped.join(", ") || "none"})` +
        (lastError ? `; last error: ${lastError}` : ""),
    );
    this.name = "EscalationTimeoutError";
  }
}

export interface ResidentialGateContext {
  url: string;
  /** The direct result, when the direct fetch returned HTML. */
  directHtml?: string;
  /** Why the direct fetch threw, when it did. */
  directError?: string;
  /** Whether a managed unblocker tier will run after residential. */
  unblockerAvailable: boolean;
}

/** Which tier produced the returned html. */
export type EscalateVia = "direct" | "captcha" | "residential" | "unblocker" | "specialist";

export interface EscalateResult {
  html: string;
  /** Whether any escalation beyond the direct fetch was used. */
  escalated: boolean;
  /** Whether the final result still looks blocked. */
  blocked: boolean;
  /** Which tier produced `html` (for logging/observability). */
  via?: EscalateVia;
  /** Rungs not attempted because the ladder deadline left too little time. */
  skipped?: EscalateVia[];
  /** HTTP status of the document in `html`, when the producing rung reported one. */
  status?: number;
  /**
   * What kind of page `html` is (see {@link classifyPage}). `blocked` stays the bot-block verdict:
   * an `app-shell` or `auth-wall` result is reported here, not as a block.
   */
  pageClass?: PageClass;
}

/**
 * Fetch a URL with tiered, block-triggered escalation:
 *
 *   Tier 3 (specialist) — if a per-domain specialist handles this URL, use it
 *     directly and skip the browser (those domains wall every self-hosted crawl).
 *   Tier 1 (direct)      — datacenter-IP fetch; the common, free, fast case.
 *   Tier 1.5 (residential) — on a block or direct navigation failure, retry ONCE
 *     through a residential proxy (defeats IP-reputation blocks and bad routes).
 *   Tier 2 (unblocker)   — still blocked: try the general managed unblocker
 *     (defeats TLS/behavioral/JS-challenge fortresses).
 *
 * Each tier returns as soon as it yields unblocked HTML. When all configured tiers
 * are exhausted the best (still-blocked) attempt is returned with blocked:true.
 */
export async function fetchWithEscalation(url: string, deps: EscalateDeps): Promise<EscalateResult> {
  const r = await escalateLadder(url, deps);
  if (!deps.reportPageClass || r.via === "specialist") return r;
  return { ...r, pageClass: classifyPage(r.html, r.status, { rendered: true, url }).class };
}

async function escalateLadder(url: string, deps: EscalateDeps): Promise<EscalateResult> {
  const now = deps.now ?? Date.now;
  const minRungMs = deps.minRungMs ?? 5_000;
  const startedAt = now();
  const tried: EscalateVia[] = [];
  const skipped: EscalateVia[] = [];
  /** Time spent waiting for the host throttle: politeness, not the page's own time, so it extends the deadline. */
  let paused = 0;
  /** Set when the page-budget cutoff timer fired; timers can fire a hair early, so remaining() may read >0 afterwards. */
  let budgetCutoff = false;
  /** Time left before the ladder deadline, or undefined when there is none. */
  const remaining = (): number | undefined =>
    deps.deadlineAt === undefined ? undefined : Math.max(0, deps.deadlineAt + paused - now());
  /** Whether a rung may start; records it as skipped when the deadline is too close. */
  const canRun = (name: EscalateVia): boolean => {
    const left = remaining();
    if (left === undefined || left >= minRungMs) return true;
    if (!skipped.includes(name)) skipped.push(name);
    return false;
  };
  /**
   * Pace, then run, cut off at the ladder deadline. The race does not stop the
   * losing work (each rung is also handed the time left and caps itself with it);
   * it guarantees the CALLER gets an answer by the deadline either way.
   */
  const timed = async <T>(name: EscalateVia, run: (timeoutMs?: number) => Promise<T>): Promise<T> => {
    tried.push(name);
    // The throttle wait (a robots Crawl-delay can be 30s) is not the page being slow, so it is not
    // charged to the page budget: the deadline moves out by what was waited.
    if (deps.throttle) {
      const waitStart = now();
      await deps.throttle.wait(url);
      paused += now() - waitStart;
    }
    const work = run(remaining());
    const left = remaining();
    if (left === undefined) return work;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cutoff = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => {
          budgetCutoff = true;
          reject(new Error(`${name} rung timeout: page budget reached after ${now() - startedAt}ms`));
        },
        left,
      );
    });
    // The losing promise may still settle later; swallow that so it is not unhandled.
    work.catch(() => {});
    return Promise.race([work, cutoff]).finally(() => clearTimeout(timer));
  };
  // Run a rung, reporting rather than swallowing a failure.
  const rung = async <T>(name: EscalateVia, run: (timeoutMs?: number) => Promise<T | null>): Promise<T | null> => {
    if (!canRun(name)) return null;
    try {
      return await timed(name, run);
    } catch (error) {
      deps.onRungError?.(name, error);
      return null;
    }
  };
  const withSkipped = (r: EscalateResult): EscalateResult => (skipped.length ? { ...r, skipped: [...skipped] } : r);
  const withStatus = (status: number | undefined) => (status !== undefined ? { status } : {});

  // Tier 3: specialist short-circuit (LinkedIn etc.) — no point trying the browser.
  if (deps.specialistFetch) {
    const viaSpecialist = await rung("specialist", () => deps.specialistFetch!(url));
    if (viaSpecialist) {
      return { html: viaSpecialist, escalated: true, blocked: false, via: "specialist" };
    }
  }

  // Tier 1: direct. A browser navigation failure is itself a reason to try the next
  // configured transport. Previously this exception escaped before residential or the
  // unblocker could run, so an intermittent page.goto timeout failed the whole crawl.
  let direct: string | undefined;
  let directStatus: number | undefined;
  let lastError: unknown;
  // Paced like every other rung, so every request this ladder sends to a host shares
  // one per-host schedule, including the site's own robots.txt Crawl-delay.
  if (canRun("direct")) {
    try {
      const page = asPage(await timed("direct", (t) => deps.fetchHtml(url, undefined, t)));
      direct = page.html;
      directStatus = page.status;
    } catch (err) {
      lastError = err;
      deps.onRungError?.("direct", err);
      // No such host, or it refuses connections: no other exit or tier can change that.
      if (isDeadHostError(err)) throw err;
    }
  }
  if (direct !== undefined && !looksBlocked(direct, directStatus)) {
    return { html: direct, escalated: false, blocked: false, via: "direct", ...withStatus(directStatus) };
  }
  // A sign-in wall is not a bot block: a residential IP, a solver or an unblocker cannot
  // log in for the caller, so none of them is tried. (Only reachable when a contentless-page
  // heuristic fired on the gate: classifyPage reports bot-block for every real block signal.)
  if (direct !== undefined && classifyPage(direct, directStatus, { rendered: true, url }).class === "auth-wall") {
    return { html: direct, escalated: false, blocked: false, via: "direct", ...withStatus(directStatus) };
  }

  let best = direct ?? "";
  let bestStatus = directStatus;
  let hasResult = direct !== undefined;
  let escalated = false;
  let via: EscalateVia = "direct";

  // Tier 1.2: captcha rung. A rotated exit does not clear a visible captcha widget,
  // so when the block IS a solvable captcha, try solving it on the current IP before
  // spending residential bandwidth. Gated on detectCaptcha so the paid solver never
  // fires on a plain IP-reputation or JS-challenge block.
  if (direct !== undefined && deps.captchaFetch && detectCaptcha(direct)) {
    const raw = await rung("captcha", (t) => deps.captchaFetch!(url, t));
    const viaCaptcha = raw ? asPage(raw) : null;
    if (viaCaptcha) {
      escalated = true;
      via = "captcha";
      if (!looksBlocked(viaCaptcha.html, viaCaptcha.status)) {
        return { html: viaCaptcha.html, escalated: true, blocked: false, via: "captcha", ...withStatus(viaCaptcha.status) };
      }
      best = viaCaptcha.html;
      bestStatus = viaCaptcha.status;
    }
  }

  // Tier 1.5: residential proxy retry.
  //
  // Skipped for hosts on the proxy bypass list. The residential vendor answers CONNECT
  // for .gov/.mil with 403, so this tier cannot reach them however many times it tries —
  // and trying is not free: it spends ~20-30s per attempt and reports a failure against
  // the exit, which walks the circuit-breaker through the whole pool and takes the
  // proxy down for the unrelated sites that do need it. Those hosts are reachable
  // directly, which the earlier direct tier already attempted.
  const env = deps.env ?? process.env;
  // Akamai-style "Access Denied" pages are TLS/bot fortresses. A residential IP
  // almost never clears them, but the retry still burns metered IProyal bandwidth
  // (full browser + assets, up to the residential timeout) before the managed
  // unblocker can run. When an unblocker is configured, skip straight to it —
  // Bright Data markdown is the tier that actually wins on those hosts (#230).
  // Empty SPA shells (Kennametal/SAIA) are NOT Access Denied: they still take
  // the residential rung, which is where IProyal does clear soft walls.
  // With a residentialGate (JEV) configured, the gate makes this call instead: the
  // residential proxy is meant for bot protection, and Access Denied is bot protection.
  const skipResidentialForWaf =
    !deps.residentialGate &&
    Boolean(deps.unblockerFetch) && direct !== undefined && isWafAccessDenied(direct);
  const proxy = shouldBypassProxy(url, env) || skipResidentialForWaf
    ? undefined
    : (deps.residentialProxy ?? env.HYPERCRAWL_RESIDENTIAL_PROXY);
  // One workload scope per rung, so the gate's reason and the page meter belong to
  // this fetch alone ([hypercrawl:proxy-bytes]).
  // Checked before the gate too: no point asking JEV about a rung with no time to run.
  const residential = proxy && canRun("residential")
    ? await runWithProxyWorkload({ feature: "residential_rung", route: "residential" }, async () => {
      let useResidential = true;
      if (requiresIpRoyalProxy(url)) setProxyReason("required_social_host");
      else if (!deps.residentialGate) setProxyReason("no_gate");
      else {
        try {
          useResidential = await deps.residentialGate({
            url,
            ...(direct !== undefined ? { directHtml: direct } : {}),
            ...(direct === undefined && lastError !== undefined
              ? { directError: lastError instanceof Error ? lastError.message : String(lastError) }
              : {}),
            unblockerAvailable: Boolean(deps.unblockerFetch),
          });
        } catch (error) {
          deps.onRungError?.("residential", error);
          setProxyReason("gate_error");
          useResidential = true;
        }
      }
      if (!useResidential) return undefined;
      // Through `rung` like the others, so the retry is paced and a proxy timeout or
      // auth failure is reported before the ladder falls through to the unblocker.
      // The error is also kept as `lastError`, so a run where no tier returns HTML
      // still throws the most recent transport failure.
      return { page: await rung("residential", async (t) => {
        try {
          await admitIpRoyalProxy(proxy, env);
          return asPage(await deps.fetchHtml(url, proxy, t));
        } catch (err) {
          lastError = err;
          throw err;
        }
      }) };
    })
    : undefined;
  if (residential) {
    escalated = true;
    const viaResidential = residential.page;
    if (viaResidential !== null) {
      hasResult = true;
      via = "residential";
      if (!looksBlocked(viaResidential.html, viaResidential.status)) {
        return {
          html: viaResidential.html, escalated: true, blocked: false, via: "residential",
          ...withStatus(viaResidential.status),
        };
      }
      best = viaResidential.html;
      bestStatus = viaResidential.status;
    }
  }

  // Tier 2: general managed unblocker — the most capable tier (defeats TLS/behavioral/
  // JS-challenge fortresses). A non-null result is a real attempt: return it when clean,
  // otherwise keep it as the best (still-blocked) attempt, mirroring the residential tier.
  // A richer-but-still-blocked unblocker page (e.g. a rendered page behind an interstitial
  // CAPTCHA) is a better "best" than the earlier direct/residential stub, and `escalated`/
  // `via` must reflect that the unblocker actually ran. `null` means the tier was
  // unavailable (no provider/key or a failed request) — leave the prior best untouched.
  if (deps.unblockerFetch) {
    const raw = await rung("unblocker", (t) => deps.unblockerFetch!(url, t));
    const viaUnblocker = raw ? asPage(raw) : null;
    if (viaUnblocker) {
      escalated = true;
      via = "unblocker";
      hasResult = true;
      if (!looksBlocked(viaUnblocker.html, viaUnblocker.status)) {
        return { html: viaUnblocker.html, escalated: true, blocked: false, via: "unblocker", ...withStatus(viaUnblocker.status) };
      }
      best = viaUnblocker.html;
      bestStatus = viaUnblocker.status;
    }
  }

  // Preserve the old failure contract when every configured transport failed to
  // return HTML. Callers still receive the underlying navigation/network exception.
  if (!hasResult) {
    // Out of time rather than out of tiers: say so, with what ran and what did not.
    const hitDeadline = deps.deadlineAt !== undefined && (skipped.length > 0 || budgetCutoff || remaining() === 0);
    if (hitDeadline) {
      const last = lastError instanceof Error ? lastError.message : lastError === undefined ? undefined : String(lastError);
      throw new EscalationTimeoutError(deps.deadlineAt! - startedAt, tried, skipped, last);
    }
    if (lastError !== undefined) throw lastError;
    throw new Error("all configured fetch tiers failed");
  }

  // Exhausted every configured tier (or the time for them) — return the best
  // (still-blocked) attempt.
  return withSkipped({ html: best, escalated, blocked: true, via, ...withStatus(bestStatus) });
}
