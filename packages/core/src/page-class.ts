/**
 * Page classification: what KIND of response is this, separate from "was the bot blocked".
 *
 * "Blocked" used to conflate three different things:
 *  - bot-block: a challenge page or a 403/429 wall (what `looksBlocked` detects);
 *  - app-shell: an SPA whose HTML carries no content until JavaScript runs;
 *  - auth-wall: a sign-in form or gate where the requested content needs an account.
 * Only the first is something escalation (residential IPs, unblockers, captcha solvers)
 * can fix. A shell needs rendering; a login wall needs credentials, not retries.
 *
 * `bot-block` is exactly the non-shell signals of `assessBlock`, so it agrees with
 * `looksBlocked`. The contentless-shell heuristics (`shell:*`) are the only block
 * decisions this module reinterprets: they become `app-shell` or `empty`.
 */
import { load } from "./cheerio.js";
import { assessBlock } from "./escalate.js";
import { isDocumentHtml } from "./documents/html.js";

export type PageClass = "content" | "bot-block" | "app-shell" | "auth-wall" | "soft-404" | "empty";

export interface PageClassification {
  class: PageClass;
  /** Signals that decided, e.g. `status:403`, `mount-root:#root`, `login-form`. */
  reasons: string[];
}

export interface ClassifyOptions {
  /** The html is a post-render DOM snapshot (after the page ran its JavaScript). */
  rendered?: boolean;
  /** The URL that was requested; a login page requested AT a login URL is content. */
  url?: string;
}

/** Soft-404 / dead-URL bodies that carry enough boilerplate to pass an emptiness check. */
const SOFT_404_MARKERS = [
  "<title>document not found</title>",
  "document not found</title>",
  "the resource you are looking for (or one of its dependencies) has been removed",
  "most likely causes:", // paired with "requested url" below
  "the requested url was not found on this server", // Apache default 404
  "404 error |",
  "the requested page does not exist",
  "404 | page not found",
];

/**
 * A <title> that says the page is a 404 or missing. Requires 404 next to error wording,
 * or a page/document "not found / does not exist" phrase, so a product number or a
 * "Lost & Found" title does not trip it.
 */
const TITLE_404 =
  /(^|[^\d])404([^\d]|$)[^<]{0,40}(not found|error|missing|does ?n[o']t exist)|(not found|error)[^<]{0,20}(^|[^\d])404([^\d]|$)|\b(page|document|file|resource)s?\b[^<|]{0,30}?\b(not found|cannot be found|could not be found|does ?n[o']t exist|no longer exists)\b/;

function titleLooks404(lower: string): boolean {
  const title = /<title[^>]*>([^<]*)<\/title>/.exec(lower)?.[1]?.trim();
  return Boolean(title && TITLE_404.test(title));
}

/**
 * The WHOLE text of the page's first <h1> is a not-found notice ("Page not found", "404",
 * "Oops! This page doesn't exist"). Sites that answer a dead URL with 200 often keep the
 * site name as the <title> and say so only in the h1. A heading that merely mentions those
 * words ("Page Not Found: a history of the 404", "Lost and Found") does not match.
 */
const H1_404 =
  /^(?:(?:oops|sorry|whoops|uh[- ]?oh)[!.,]*\s*)?(?:(?:error\s*)?404(?:\s*error)?(?:\s*[-–—:|.!]+\s*|\s+)?)?(?:(?:(?:the|this)\s+)?(?:page|document)\s+(?:(?:was\s+|is\s+)?not\s+found|(?:can(?:no|['’])t|could\s*n[o'’]t)\s+be\s+found|does\s*n[o'’]t\s+exist|no\s+longer\s+exists)|not\s+found)?[.!]*$/;

function h1Looks404(lower: string): boolean {
  // An h1 in a comment or a <template> is not on the page.
  const visible = lower.replace(/<!--[\s\S]*?-->/g, " ").replace(/<template\b[\s\S]*?<\/template>/g, " ");
  const m = /<h1\b[^>]*>([\s\S]{0,400}?)<\/h1>/.exec(visible);
  if (!m) return false;
  const text = (m[1] ?? "").replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/g, " ").replace(/&#0?39;|&rsquo;|&apos;/g, "'").replace(/\s+/g, " ").trim();
  return text.length <= 80 && /404|found|exist/.test(text) && H1_404.test(text);
}

/** Lowercased html reads as a soft-404 / document-not-found page. */
export function looksSoft404(lower: string, opts: { richContent?: boolean } = {}): boolean {
  if (titleLooks404(lower)) return true;
  // A bare "404" / "Not Found" h1 is a notice only on a page with little else on it: on a
  // prose-rich page it is a heading (an article about HTTP 404, a song called "404").
  if (!opts.richContent && h1Looks404(lower)) return true;
  if (SOFT_404_MARKERS.some((m) => lower.includes(m))) {
    if (lower.includes("most likely causes:") && !lower.includes("requested url")) return false;
    return true;
  }
  if (lower.includes("no results found") && lower.includes("the application has encountered")) return true;
  if (lower.includes("page not found") && lower.includes("automatically redirect")) return true;
  return false;
}

/** Visible text below this is "little text" (a shell or empty page). */
const SHELL_TEXT_CHARS = 200;
/** A page with at least this much visible text and prose is content whatever else it holds. */
const RICH_TEXT_CHARS = 1200;
/** Auth walls are short: a login form dominating the page. */
const AUTH_MAX_TEXT_CHARS = 1500;
const GATE_MAX_TEXT_CHARS = 700;

const MOUNT_ROOT = "#root, #app, #__next, #__nuxt, #___gatsby, #svelte, #react-root, #q-app, [data-reactroot], [ng-version], app-root, div[data-server-rendered], #main-app";
const LOGIN_URL = /\/(?:log[-_]?in|sign[-_]?in|sign[-_]?up|register|auth|authenticate|session|sso|account\/login|accounts\/login|users\/sign_in)(?:[/?#.]|$)|[?&](?:login|signin)=/i;
const LOGIN_HEADING = /\b(?:sign|log)[\s-]?in\b|\blogin\b|\bsign[\s-]?up\b|\bcreate (?:an |your )?account\b|\bwelcome back\b|\bauthenticat/;
/** A phrase that gates the page by itself ("please sign in", "sign in to continue", "members only"). */
const GATE_PHRASE = /\bplease (?:sign|log)[\s-]?in\b|\b(?:sign|log)[\s-]?in required\b|\blogin required\b|\byou (?:must|need to|have to) (?:be )?(?:signed|logged|sign|log)[\s-]?in\b|\bauthentication required\b|\bmembers[ -]only\b|\b(?:sign|log)[\s-]?in to (?:continue|view|see|read|access)\b|\bcreate an account to\b/;
/**
 * "Sign in to / or / with ..." also reads as an instruction in ordinary text ("how to log in to
 * your router"), so it gates only beside a sign-in control, and never in a how-to phrasing.
 */
const WEAK_GATE_PHRASE = /\b(?:sign|log)[\s-]?in (?:to|or|with)\b/;
const HOW_TO_SIGN_IN = /\b(?:how (?:to|do (?:i|you)|can (?:i|you))|trouble|help|problems?) (?:sign|log)[\s-]?(?:in|ing in)\b/g;
/** Text of a control that signs the user in. */
const SIGN_IN_CONTROL = /^(?:(?:sign|log)[\s-]?in|login)\b/;
/** The h1 of an identifier-first sign-in page; sign-up alone is not a sign-in heading. */
const SIGN_IN_HEADING = /\b(?:sign|log)[\s-]?in\b|\blogin\b|\bwelcome back\b|\bauthenticat/;
/** Fields a sign-in form asks for: an identifier (email, phone, user name; a bare text box) or a password. */
const SIGN_IN_FIELD = "input[type='email' i], input[type='tel' i], input[type='text' i], input[type='password' i], input:not([type])";
/** A sign-in form is short; a longer form (contact, checkout, signup survey) is something else. */
const SIGN_IN_MAX_FIELDS = 3;
/** A form whose field or the form itself reads as search ("search_query", "Search help", action=/find). */
const SEARCH_LIKE = /(^|[\s_\-/])(q|query|search\w*|keywords?|s|find|lookup|term)($|[\s_\-/?.])|search/i;
/** Submit text of an identifier-first sign-in step. */
const SIGN_IN_SUBMIT = /^(?:(?:sign|log)[\s-]?in|login|continue|next)\b/;
/** Submit text of a newsletter / waitlist / sign-up form. */
const NOT_SIGN_IN_SUBMIT = /\b(?:subscribe|join|notify|sign[\s-]?up|register|send|submit)\b/;
/** Forms here are not the page's own sign-in: hidden, a closed or modal dialog, or the footer. */
const OFF_PAGE_FORM = "[hidden], [aria-hidden='true' i], dialog, [role='dialog' i], [role='alertdialog' i], footer";
const ENABLE_JS = /enable javascript|javascript (?:is )?(?:required|disabled)|requires javascript|turn on javascript|you need to enable js/;

const norm = (s: string): string => s.replace(/\s+/g, " ").trim().toLowerCase();

interface Probe {
  visible: string;
  title: string;
  headings: string[];
  noscript: string;
  proseParagraphs: number;
  mountRoot: string | null;
  scripts: number;
  moduleOrBundle: number;
  inlineScriptBytes: number;
  hasPassword: boolean;
  hasEmailOrText: boolean;
  hasLandmarkContent: boolean;
  /** A short form asking for an account identifier (email, phone, user name) or a password; not a search form. */
  hasSignInForm: boolean;
  /** The h1 reads as sign-in / log-in (h2s are often header links and modals; titles carry promos like "sign up and save"). */
  mainLoginHeading: boolean;
  /** A visible link or button that reads "sign in" / "log in". */
  signInControl: boolean;
}

function probe(html: string): Probe {
  const $ = load(html.replace(/>(?=<)/g, "> "));
  const title = norm($("title").first().text());
  const noscript = norm($("noscript").text());
  const scripts = $("script");
  let moduleOrBundle = 0;
  let inlineScriptBytes = 0;
  scripts.each((_, el) => {
    const src = $(el).attr("src");
    if (src) {
      if (/\.m?js(?:[?#]|$)/i.test(src) || $(el).attr("type") === "module") moduleOrBundle++;
    } else if (($(el).attr("type") ?? "text/javascript").toLowerCase().includes("javascript") || !$(el).attr("type")) {
      inlineScriptBytes += ($(el).html() ?? "").length;
    }
  });
  let mountRoot: string | null = null;
  for (const el of $(MOUNT_ROOT).toArray()) {
    const name = (el as { name?: string }).name ?? "div";
    const id = $(el).attr("id");
    mountRoot = id ? `#${id}` : name;
    break;
  }
  const hasPassword = $("input[type='password' i]").length > 0;
  const hasEmailOrText = $("input[type='email' i], input[type='text' i], input[type='tel' i], input:not([type])").length > 0;
  const hasSignInForm = $("form").toArray().some((f) => {
    const form = $(f);
    if (form.closest(OFF_PAGE_FORM).length > 0) return false;
    const attrs = (el: ReturnType<typeof $>): string =>
      ["role", "action", "name", "id", "class", "placeholder", "aria-label", "title"].map((a) => el.attr(a) ?? "").join(" ");
    if (SEARCH_LIKE.test(`${form.attr("role") ?? ""} ${form.attr("action") ?? ""} ${form.attr("id") ?? ""} ${form.attr("name") ?? ""} ${form.attr("aria-label") ?? ""}`)) return false;
    if (form.find("textarea, input[type='search' i], select").length > 0) return false;
    const fields = form.find(SIGN_IN_FIELD).toArray().filter((i) => $(i).closest("[hidden], [aria-hidden='true' i]").length === 0);
    if (fields.some((i) => SEARCH_LIKE.test(attrs($(i))))) return false;
    if (fields.length < 1 || fields.length > SIGN_IN_MAX_FIELDS) return false;
    if (fields.some((i) => ($(i).attr("type") ?? "").toLowerCase() === "password")) return true;
    // Identifier only: the submit control must read as a sign-in step, not a newsletter or sign-up.
    const submits = form.find("button, input[type='submit' i], input[type='button' i], [role='button' i]").toArray()
      .map((b) => norm(`${$(b).text()} ${$(b).attr("value") ?? ""} ${$(b).attr("aria-label") ?? ""}`)).filter(Boolean);
    if (fields.length === 1 && submits.some((t) => NOT_SIGN_IN_SUBMIT.test(t) && !SIGN_IN_SUBMIT.test(t))) return false;
    return submits.some((t) => SIGN_IN_SUBMIT.test(t));
  });
  // React streams a Suspense boundary's server-rendered HTML as <div hidden id="S:0"> and an
  // inline script moves it into place. No script has run on a plain HTTP read, so the page's
  // real text is still in that hidden segment: count it.
  $("div[hidden][id^='S:']").removeAttr("hidden");
  $("script, style, noscript, template, [hidden], [aria-hidden='true']").remove();
  const headings = $("h1, h2").toArray().map((h) => norm($(h).text())).filter(Boolean);
  const mainLoginHeading = $("h1").toArray().map((h) => norm($(h).text())).some((h) => h.length > 0 && h.length <= 120 && SIGN_IN_HEADING.test(h));
  const signInControl = $("a, button, input[type='submit' i], input[type='button' i], [role='button' i]").toArray()
    .some((b) => { const t = norm(`${$(b).text()} ${$(b).attr("value") ?? ""}`); return t.length <= 30 && SIGN_IN_CONTROL.test(t); });
  const proseParagraphs = $("p, li, td, blockquote, dd").toArray().filter((p) => norm($(p).text()).length >= 60).length;
  const hasLandmarkContent = $("article, main").toArray().some((e) => norm($(e).text()).length >= 300);
  const visible = norm($("body").text());
  return {
    visible, title, headings, noscript, proseParagraphs, mountRoot, scripts: scripts.length,
    moduleOrBundle, inlineScriptBytes, hasPassword, hasEmailOrText, hasLandmarkContent, hasSignInForm, mainLoginHeading, signInControl,
  };
}

function isLoginUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return LOGIN_URL.test(u.pathname + u.search);
  } catch {
    return LOGIN_URL.test(url);
  }
}

/** Evidence that the page is an application bootstrap rather than a document. */
function shellEvidence(p: Probe): string[] {
  const out: string[] = [];
  if (p.mountRoot) out.push(`mount-root:${p.mountRoot}`);
  if (ENABLE_JS.test(p.noscript) || ENABLE_JS.test(p.visible)) out.push("enable-javascript");
  if (p.moduleOrBundle >= 2) out.push(`bundles:${p.moduleOrBundle}`);
  else if (p.moduleOrBundle >= 1 && p.scripts <= 3) out.push("bundle");
  if (p.inlineScriptBytes >= 20_000) out.push("large-inline-script");
  return out;
}

/**
 * Classify a response. Pure and synchronous. `status` is the HTTP status of the final
 * document when known. See the module comment for what each class means.
 */
export function classifyPage(html: string, status?: number, opts: ClassifyOptions = {}): PageClassification {
  const rendered = opts.rendered === true;
  const tag = (r: string[]): string[] => (rendered ? [...r, "rendered"] : r);

  // An extracted PDF/Office document is content, whatever words it contains.
  if (isDocumentHtml(html) && (status === undefined || status < 400)) return { class: "content", reasons: ["document"] };

  // Bot blocks: exactly assessBlock's non-shell signals (so `looksBlocked` agrees).
  const assessment = assessBlock(html, status);
  const botReasons = assessment.reasons.filter((r) => !r.startsWith("shell:"));
  if (botReasons.length > 0) return { class: "bot-block", reasons: botReasons };

  const lower = html.toLowerCase();
  const p = probe(html);
  const text = p.visible.length;
  const rich = text >= RICH_TEXT_CHARS && p.proseParagraphs >= 3;

  // Dead URL.
  if (status === 404 || status === 410) {
    if (!rich || looksSoft404(lower)) return { class: "soft-404", reasons: tag([`status:${status}`]) };
  }
  if (!rich && looksSoft404(lower)) return { class: "soft-404", reasons: tag(["soft-404-markers"]) };
  if (status !== undefined && status >= 404 && status < 500 && status !== 401 && status !== 403 && !rich && text < 400) {
    return { class: "soft-404", reasons: tag([`status:${status}`]) };
  }

  // Auth wall: a sign-in form or gate dominating a short page, at a non-login URL.
  if (!rich && !isLoginUrl(opts.url)) {
    const loginHeading = [p.title, ...p.headings].some((h) => h.length <= 120 && LOGIN_HEADING.test(h));
    const texts = [p.visible, p.title, ...p.headings];
    const gate = texts.some((t) => GATE_PHRASE.test(t)) ||
      (p.signInControl && texts.some((t) => WEAK_GATE_PHRASE.test(t.replace(HOW_TO_SIGN_IN, ""))));
    const reasons: string[] = [];
    if (status === 401) reasons.push("status:401");
    if (p.hasPassword && text < AUTH_MAX_TEXT_CHARS && (loginHeading || gate || text < 800)) {
      reasons.push("login-form");
      if (loginHeading) reasons.push("login-heading");
    } else if (p.hasSignInForm && p.mainLoginHeading && text < AUTH_MAX_TEXT_CHARS) {
      // Identifier-first sign-in (email or phone first, password on the next step).
      reasons.push("signin-form");
    } else if (gate && text < GATE_MAX_TEXT_CHARS && p.proseParagraphs <= 2) {
      reasons.push("sign-in-gate");
    } else if (status === 401 && text < AUTH_MAX_TEXT_CHARS) {
      // Reason already recorded.
    } else reasons.length = 0;
    if (reasons.length > 0) return { class: "auth-wall", reasons: tag(reasons) };
  }

  // Little text: an app shell (evidence of a JS app) or simply empty.
  const thin = text < SHELL_TEXT_CHARS || (p.proseParagraphs === 0 && !p.hasLandmarkContent && text < 400);
  if (thin) {
    const evidence = shellEvidence(p);
    const bootOnly = text < SHELL_TEXT_CHARS;
    // One script file alone is weak evidence: a short notice with a real paragraph is a page.
    const notice = evidence.every((e) => e === "bundle") && p.proseParagraphs > 0;
    if (evidence.length > 0 && bootOnly && !notice) return { class: "app-shell", reasons: tag(evidence) };
    if (text < 50 || assessment.reasons.some((r) => r.startsWith("shell:"))) {
      return { class: "empty", reasons: tag(text < 50 ? ["no-text"] : assessment.reasons) };
    }
    // A few lines of real text without app evidence: a small page, content.
    return { class: "content", reasons: tag(["short-text"]) };
  }

  return { class: "content", reasons: tag([rich ? "rich-text" : "readable-text"]) };
}
