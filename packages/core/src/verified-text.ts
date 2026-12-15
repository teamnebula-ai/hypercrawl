/**
 * Verified-text rung for the data intent (Phase 5 S2).
 *
 * The data intent normally claims success only from structured data (API replay,
 * hydration, JSON-LD). On real pages the needle is very often present in the page
 * text while no structured record carries it. This module decides when that text is
 * trustworthy enough to claim: the needle must be a whole-token (normalised) match
 * inside the page's MAIN content blocks — not nav/header/footer/aside/cookie/
 * breadcrumb chrome, not script/hidden content, not the <title> or meta tags — on a
 * page that is not blocked, not a soft 404, not an auth wall and not an empty app
 * shell. A claim carries the matched span plus its neighbouring blocks and a
 * confidence below every structured rung.
 *
 * Pure and synchronous: HTML in, verdict out. No IO.
 */
import { load } from "./cheerio.js";
import { normalizeForMatch } from "./acquire.js";
import { looksBlocked } from "./escalate.js";

/** Confidence reported for a verified-text claim. Structured rungs carry none (implicitly 1). */
export const TEXT_VERIFIED_CONFIDENCE = 0.6;

/** Main text shorter than this cannot vouch for a match (shells, stubs, error pages). */
const MIN_MAIN_CHARS = 150;
/** An auth wall is a short page; longer pages with a login box are real content. */
const AUTH_WALL_MAX_CHARS = 1500;
const MAX_SPAN_CHARS = 500;
const MAX_CONTEXT_CHARS = 1200;

export type VerifiedTextReason =
  | "no-needle"
  | "blocked"
  | "soft-404"
  | "auth-wall"
  | "app-shell"
  | "thin"
  | "not-in-main";

export interface VerifiedTextPayload {
  verified: "main-text";
  /** The needle as the page spells it (best effort; falls back to the normalised text). */
  match: string;
  /** The main-content block holding the first match (trimmed around the match when long). */
  text: string;
  /** That block with the blocks before and after it. */
  context: string;
  /** Matching main-content blocks on the page. */
  occurrences: number;
  confidence: number;
}

export type VerifiedTextResult =
  | { ok: true; payload: VerifiedTextPayload }
  | { ok: false; reason: VerifiedTextReason };

/** `HYPERCRAWL_DATA_TEXT_VERIFIED=0` turns the rung off. Default on. */
export function textVerifiedEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = env.HYPERCRAWL_DATA_TEXT_VERIFIED;
  if (v === undefined) return true;
  return !["0", "false", "no", "off"].includes(v.trim().toLowerCase());
}

type N = { type: string; name?: string; data?: string; children?: N[] };

const BLOCK_TAGS = new Set([
  "div", "p", "li", "ul", "ol", "dl", "dd", "dt", "table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption",
  "section", "article", "main", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "figure", "figcaption",
  "form", "fieldset", "details", "summary", "address", "hgroup", "body",
  // Sectioning boxes: an in-article <header> often holds an inline byline right before the
  // h1; joined as inline text the title would read "0 commentsMeet The Book" and never match.
  "header", "footer", "center", "menu", "search",
]);

/** Elements that are never main content. */
const DROP_SELECTOR = [
  "script", "style", "noscript", "template", "svg", "iframe", "canvas", "object", "embed", "select", "option",
  "[hidden]", "[aria-hidden='true']", "nav", "aside", "dialog",
  "[role='navigation']", "[role='banner']", "[role='contentinfo']", "[role='complementary']", "[role='dialog']",
  "[role='alertdialog']", "[role='search']", "[role='menu']", "[role='menubar']",
].join(",");

/** Class/id words that mark site chrome or overlays. Matched on whole words only. */
const CHROME_WORDS = new Set([
  "cookie", "cookies", "consent", "gdpr", "breadcrumb", "breadcrumbs", "sidebar", "navbar", "nav", "navigation",
  "topbar", "masthead", "footer", "newsletter", "popup", "modal", "overlay", "skiplink", "sharebar", "megamenu",
  "mainmenu",
]);

const SOFT_404_TITLE =
  /\b(?:404|error 404|not found|page (?:can(?:no|')t|could ?n[o']t|does ?n[o']t|did ?n[o']t) (?:be )?(?:found|exist)|(?:no longer|not) (?:available|exists?)|does ?n[o']t exist|nothing (?:was )?found|page unavailable|page missing|oops)\b/i;
const SOFT_404_BODY =
  /\b(?:(?:we |i )?(?:could ?n[o']t|can(?:no|')t|were unable to|was unable to|unable to) find|page (?:you (?:requested|were looking for|are looking for|tried)|(?:can(?:no|')t|could ?n[o']t) be found)|(?:this|the) page (?:does ?n[o']t|no longer) exist|no (?:results|matches|products|items) (?:found|for|match)|0 results)\b/i;
const AUTH_HEADING = /\b(?:sign ?in|log ?in|log in|sign in|please (?:log|sign) ?in|authentication required|session expired)\b/i;

const isWordChar = (c: string | undefined): boolean => c !== undefined && /[\p{L}\p{N}_]/u.test(c);

const clean = (s: string): string => s.replace(/\s+/g, " ").trim();

function hasChromeWord(value: string | undefined): boolean {
  if (!value) return false;
  // "cookie-banner", "site_footer", "SideBar" -> words; camelCase split.
  const words = value.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/);
  if (words.some((w) => CHROME_WORDS.has(w))) return true;
  const joined = words.join("");
  return joined.includes("cookiebanner") || joined.includes("cookieconsent");
}

interface Block {
  text: string;
  heading: boolean;
}

/** Walk the DOM into text blocks: block-level elements separate blocks, inline text joins. */
function blocksOf(root: N): Block[] {
  const out: Block[] = [];
  const walk = (node: N, heading: boolean): void => {
    let run = "";
    const flush = (): void => {
      const t = clean(run);
      if (t) out.push({ text: t, heading });
      run = "";
    };
    for (const c of node.children ?? []) {
      if (c.type === "text") run += c.data ?? "";
      else if (c.type === "tag" || c.type === "script" || c.type === "style") {
        const name = (c.name ?? "").toLowerCase();
        if (name === "br") run += " ";
        else if (BLOCK_TAGS.has(name)) {
          flush();
          walk(c, /^h[1-6]$/.test(name));
        } else run += textOf(c);
      }
    }
    flush();
  };
  walk(root, false);
  return out;
}

function textOf(n: N): string {
  if (n.type === "text") return n.data ?? "";
  let s = "";
  for (const c of n.children ?? []) s += textOf(c);
  return s;
}

/** Index of `needle` in `hay` as a whole token (alphanumeric edges must not abut a word char). */
function tokenIndexOf(hay: string, needle: string, from = 0): number {
  const first = needle[0];
  const last = needle[needle.length - 1];
  let i = hay.indexOf(needle, from);
  while (i !== -1) {
    const before = i > 0 ? hay[i - 1] : undefined;
    const after = hay[i + needle.length];
    const leftOk = !isWordChar(first) || !isWordChar(before);
    const rightOk = !isWordChar(last) || !isWordChar(after);
    if (leftOk && rightOk) return i;
    i = hay.indexOf(needle, i + 1);
  }
  return -1;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The page's own spelling of the needle inside `block`, when a plain regex can find it. */
function spanIn(block: string, needle: string): string | null {
  const parts = needle.trim().split(/\s+/).map(escapeRe);
  if (parts.length === 0) return null;
  try {
    const m = new RegExp(parts.join("\\s+"), "iu").exec(block);
    return m ? m[0] : null;
  } catch {
    return null;
  }
}

/** Trim a long block to a window around the match. */
function windowAround(text: string, at: number, len: number, max: number): string {
  if (text.length <= max) return text;
  const start = Math.max(0, Math.min(at - Math.floor((max - len) / 2), text.length - max));
  return (start > 0 ? "…" : "") + text.slice(start, start + max) + (start + max < text.length ? "…" : "");
}

/**
 * Is `needle` verified in the main content of `html`? Returns the payload for a claim,
 * or the reason the rung declined.
 */
export function verifyNeedleInMainText(html: string, needle: string): VerifiedTextResult {
  const n = normalizeForMatch(needle);
  if (n === "") return { ok: false, reason: "no-needle" };
  if (looksBlocked(html)) return { ok: false, reason: "blocked" };

  const $ = load(html);
  const title = clean($("title").first().text());
  const hasPassword = $("input[type='password' i]").length > 0;
  const h1s = $("h1").toArray().map((h) => clean($(h).text()));

  // Chrome and non-content first.
  $(DROP_SELECTOR).remove();
  $("[class],[id]").each((_, el) => {
    const tag = ((el as unknown as N).name ?? "").toLowerCase();
    if (tag === "html" || tag === "body" || tag === "main" || tag === "article") return;
    if (!hasChromeWord($(el).attr("class")) && !hasChromeWord($(el).attr("id"))) return;
    // Never drop a wrapper that holds the page's main content.
    if ($(el).find("main, article, [role='main']").length > 0) return;
    $(el).remove();
  });
  // <header>/<footer> are page chrome unless they belong to a content section. A plain
  // (unlinked) <h1> inside one is still the page's own heading — a link is a logo.
  $("header, footer")
    .filter((_, el) => $(el).closest("article, section, main, [role='main']").length === 0)
    .each((_, el) => {
      const keep = $(el)
        .find("h1")
        .filter((__, h) => $(h).find("a").length === 0 && $(h).closest("a").length === 0)
        .toArray();
      if (keep.length > 0 && $(el).closest("nav, aside").length === 0) $(el).replaceWith(keep.map((h) => $.html(h)).join(""));
      else $(el).remove();
    });

  // App shell: an empty framework mount point with scripts and no text of its own.
  const mount = $("#root, #app, #__next, #___gatsby, #__nuxt, [data-reactroot]").first();
  const bodyText = clean($("body").text());
  if (mount.length > 0 && clean(mount.text()).length < 40 && bodyText.length < MIN_MAIN_CHARS) {
    return { ok: false, reason: "app-shell" };
  }

  // Main region: landmark main/article (outermost) plus the page's own <h1>, else the
  // whole (de-chromed) body.
  const els = $("main, [role='main'], article, h1").toArray();
  const top = els
    .filter((el) => !els.some((o) => o !== el && $.contains(o, el)))
    .filter((el) => (el as unknown as N).name === "h1" || clean($(el).text()).length >= 40) as unknown as N[];
  const roots: N[] = top.some((el) => el.name !== "h1") ? top : ($("body").toArray() as unknown as N[]);
  const blocks: Block[] = roots.flatMap((r) => blocksOf(r));
  const mainChars = blocks.reduce((s, b) => s + b.text.length, 0);

  // Page-level verdicts.
  const heading = h1s[0] ?? "";
  if (hasPassword && (AUTH_HEADING.test(heading) || AUTH_HEADING.test(title) || mainChars < AUTH_WALL_MAX_CHARS)) {
    return { ok: false, reason: "auth-wall" };
  }
  const lead = blocks.slice(0, 3).map((b) => b.text).join(" ").slice(0, 300);
  if (
    (title.length <= 100 && SOFT_404_TITLE.test(title)) ||
    (heading.length > 0 && heading.length <= 100 && SOFT_404_TITLE.test(heading)) ||
    SOFT_404_BODY.test(lead)
  ) {
    return { ok: false, reason: "soft-404" };
  }
  if (mainChars < MIN_MAIN_CHARS) return { ok: false, reason: "thin" };

  // The needle must sit in a main-content block, as a whole token.
  let first = -1;
  let firstAt = -1;
  let occurrences = 0;
  const normBlocks = blocks.map((b) => normalizeForMatch(b.text));
  for (let i = 0; i < blocks.length; i++) {
    const at = tokenIndexOf(normBlocks[i]!, n);
    if (at === -1) continue;
    occurrences++;
    if (first === -1) {
      first = i;
      firstAt = at;
    }
  }
  if (first === -1) return { ok: false, reason: "not-in-main" };

  const block = blocks[first]!.text;
  const span = spanIn(block, needle) ?? n;
  const at = Math.max(0, block.toLowerCase().indexOf(span.toLowerCase()));
  const text = windowAround(block, at >= 0 ? at : firstAt, span.length, MAX_SPAN_CHARS);
  const side = (t: string | undefined, tail: boolean): string | undefined => {
    if (!t) return undefined;
    const cap = Math.floor((MAX_CONTEXT_CHARS - text.length) / 2);
    if (cap <= 0) return undefined;
    return t.length <= cap ? t : tail ? "\u2026" + t.slice(-cap) : t.slice(0, cap) + "\u2026";
  };
  const context = [side(blocks[first - 1]?.text, true), text, side(blocks[first + 1]?.text, false)]
    .filter((x): x is string => Boolean(x))
    .join("\n");
  return {
    ok: true,
    payload: { verified: "main-text", match: span, text, context, occurrences, confidence: TEXT_VERIFIED_CONFIDENCE },
  };
}
