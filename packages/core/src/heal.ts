import type { CheerioAPI } from "cheerio";
import type { Element } from "domhandler";

// Self-healing selector cascade, ported from Ghost. When a stored CSS selector
// breaks (site redesign) we recover the element via a structural-fingerprint
// cascade instead of failing. This operates purely on a cheerio document so it
// is deterministic and unit-testable without a browser.
//
// Types stay LOCAL here. HealInput is structurally compatible with the shared
// SelectorSet but stays decoupled on purpose.

// djb2 text hash — ported EXACTLY for cross-tool compatibility with Ghost.
export function djb2(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(16).padStart(8, "0").slice(0, 8);
}

export interface Fingerprint {
  tagPath: string;
  textHash: string;
  landmark: string;
  position: number;
}

const LANDMARK_TAGS = ["main", "nav", "header", "footer", "aside", "article", "section", "form"];
const ROLE_TO_TAG: Record<string, string> = {
  main: "main",
  navigation: "nav",
  banner: "header",
  contentinfo: "footer",
  complementary: "aside",
};

function tagOf(el: Element): string {
  return el.tagName.toLowerCase();
}

function isElement(node: unknown): node is Element {
  return !!node && (node as { type?: string }).type === "tag";
}

// Element.parent is loosely typed (ParentNode | null); return the parent as a
// real Element when it is one, else undefined. Annotated to avoid TS circular
// self-reference inference in the ancestor-walking loops below.
function parentElement(el: Element): Element | undefined {
  const parent: unknown = el.parent;
  return isElement(parent) ? parent : undefined;
}

// Lowercased tag names of the element and up to 4 ancestors, joined by "/"
// (root-first), e.g. "div/ul/li/a".
function tagPathOf(el: Element): string {
  const chain: string[] = [tagOf(el)];
  let cur: Element | undefined = el;
  while (chain.length < 5) {
    const parent = parentElement(cur);
    if (!parent) break;
    chain.push(tagOf(parent));
    cur = parent;
  }
  return chain.reverse().join("/");
}

// Nearest ancestor (incl. self, within 10 hops) that is a landmark tag OR has a
// mapped ARIA role; else "none".
function landmarkOf(el: Element): string {
  let cur: Element | undefined = el;
  let hops = 0;
  while (cur && hops < 10) {
    const tag = tagOf(cur);
    if (LANDMARK_TAGS.includes(tag)) return tag;
    const role = (cur.attribs?.role ?? "").trim().toLowerCase();
    const mapped = ROLE_TO_TAG[role];
    if (mapped) return mapped;
    cur = parentElement(cur);
    hops++;
  }
  return "none";
}

// Index of the element among its parent's children OF THE SAME TAG (0-based;
// 0 if no parent).
function positionOf(el: Element): number {
  const parent = parentElement(el);
  if (!parent) return 0;
  const tag = tagOf(el);
  let idx = 0;
  for (const child of parent.children) {
    if (!isElement(child)) continue;
    if (child === el) return idx;
    if (tagOf(child) === tag) idx++;
  }
  return idx;
}

export function computeFingerprint($: CheerioAPI, el: Element): Fingerprint {
  const text = $(el).text().trim().slice(0, 200);
  return {
    tagPath: tagPathOf(el),
    textHash: text ? djb2(text) : "00000000",
    landmark: landmarkOf(el),
    position: positionOf(el),
  };
}

export function fingerprintString(fp: Fingerprint): string {
  return `${fp.tagPath}>${fp.textHash}>${fp.landmark}>${fp.position}`;
}

export function parseFingerprint(s: string): Fingerprint {
  const [tagPath = "", textHash = "00000000", landmark = "none", position = "0"] = s.split(">");
  return { tagPath, textHash, landmark, position: Number(position) || 0 };
}

// Fraction of the last-N tag steps that match, aligned from the leaf.
function tagPathSimilarity(a: string, b: string): number {
  const as = a.split("/");
  const bs = b.split("/");
  const n = Math.min(as.length, bs.length);
  if (n === 0) return 0;
  let matched = 0;
  for (let i = 1; i <= n; i++) {
    if (as[as.length - i] === bs[bs.length - i]) matched++;
  }
  return matched / n;
}

function positionScore(candidate: number, stored: number): number {
  const d = Math.abs(candidate - stored);
  if (d === 0) return 0.2;
  if (d <= 3) return 0.2 * (1 - Math.min(d, 4) / 4);
  return 0;
}

// Score a candidate element against a stored fingerprint. Weights are
// load-bearing — match Ghost exactly. Returns 0..1.
export function scoreCandidate($: CheerioAPI, el: Element, fp: Fingerprint): number {
  const cand = computeFingerprint($, el);
  let score = 0;
  score += tagPathSimilarity(cand.tagPath, fp.tagPath) * 0.3;
  if (fp.textHash !== "00000000" && cand.textHash === fp.textHash) score += 0.35;
  if (cand.landmark === fp.landmark) score += 0.15;
  score += positionScore(cand.position, fp.position);
  return score;
}

export type HealStrategy = "by_fingerprint" | "text_match" | "aria_fuzzy" | "sibling_proximity";

export interface HealResult {
  strategy: HealStrategy;
  selector: string;
  confidence: number;
}

export interface HealInput {
  primary: { selector: string; method?: string };
  fallbacks?: { selector: string; method?: string }[];
  fingerprint?: string;
  textHint?: string;
  ariaHint?: string;
}

// Split a selector on top-level occurrences of the given separator predicate,
// ignoring anything inside [...], (...) or quotes.
function splitTopLevel(selector: string, isSep: (ch: string) => boolean): string[] {
  const parts: string[] = [];
  let depthBracket = 0;
  let depthParen = 0;
  let quote: string | null = null;
  let cur = "";
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i]!;
    if (quote) {
      cur += ch;
      if (ch === "\\" && i + 1 < selector.length) {
        cur += selector[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < selector.length) {
      cur += ch + selector[++i];
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[") depthBracket++;
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === "(") depthParen++;
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1);
    if (depthBracket === 0 && depthParen === 0 && !quote && isSep(ch)) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

// Tag of a selector's SUBJECT — the last compound, i.e. the element the
// selector actually selects: "div.card > span.price" -> "span", "li.item" ->
// "li", "#id" / "[data-x]" -> "*". For a selector list ("a, b") the subjects
// must agree, else "*".
export function baseTagOf(selector: string): string {
  const alternatives = splitTopLevel(selector, (ch) => ch === ",");
  const tags = new Set<string>();
  for (const alt of alternatives) {
    const compounds = splitTopLevel(alt, (ch) => /[\s>+~]/.test(ch));
    const subject = compounds[compounds.length - 1] ?? "";
    const m = subject.match(/^([a-zA-Z][\w-]*)/);
    tags.add(m?.[1] ? m[1].toLowerCase() : "*");
  }
  if (tags.size !== 1) return "*";
  return [...tags][0]!;
}

function attr(el: Element, name: string): string | undefined {
  const v = el.attribs?.[name];
  return v && v.length ? v : undefined;
}

// True when `el` is a descendant of `ancestor` (walking up the parent chain).
function isDescendantOf(el: Element, ancestor: Element): boolean {
  let cur = parentElement(el);
  while (cur) {
    if (cur === ancestor) return true;
    cur = parentElement(cur);
  }
  return false;
}

// Among the candidates satisfying `pred`, prefer the MOST SPECIFIC matches: those
// that contains no other matching candidate (the innermost). text_match/aria_fuzzy
// scan candidates in document order, but when the stored selector has no leading
// tag (`#id`, `[data-x]`, `[ref=...]` — including everything learn.ts emits)
// baseTagOf yields '*', so candidates are `$("*")` — every element, with each
// ancestor BEFORE its descendants. A bare first-match-wins would then return an
// enclosing wrapper: for text_match that is `<html>` (its aggregated text contains
// every hint), healing to a useless whole-document `"html"` selector. Picking the
// innermost match returns the element that actually bears the text/label. Among
// matches in separate subtrees the first in document order still wins (the original
// tie-break), so single-match cases (a specific base tag like `button`) are
// unchanged.
// Every innermost match (no other match nested inside it), in document order.
// More than one means the hint is ambiguous on this page: several separate
// elements bear it, and picking the first is a guess.
function innermostMatches(candidates: Element[], pred: (el: Element) => boolean): Element[] {
  const matches = candidates.filter(pred);
  if (matches.length <= 1) return matches;
  const inner = matches.filter((el) => !matches.some((other) => other !== el && isDescendantOf(other, el)));
  return inner.length ? inner : [matches[0]!];
}

function normText(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

// Count matches for a candidate selector, treating a malformed selector (which
// cheerio/css-select THROWS on) as zero. Mirrors selector.ts's resolve-side
// guard so buildSelector never crashes the heal cascade on a tag/value shape we
// failed to anticipate.
function uniqueMatchCount($: CheerioAPI, selector: string): number {
  try {
    return $(selector).length;
  } catch {
    return 0;
  }
}

// Escape a value for embedding inside a double-quoted CSS attribute selector
// (`[attr="<value>"]`). A raw `"` (or `\`) in the value terminates the quoted
// string early — cheerio/css-select then throws "Attribute selector didn't
// terminate", which would crash the heal cascade here AND resolveSelector at
// replay (neither has a try/catch) if such a selector were promoted into a
// template. Backslash first, then the quote, per CSS string-escaping rules.
function escapeAttrValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

// Serialize a string as a CSS identifier, per the CSSOM `CSS.escape` algorithm
// (https://drafts.csswg.org/cssom/#serialize-an-identifier). buildSelector drops
// the element's raw id (`#${id}`) and raw tag name (`${tag}[...]`, `${tag}.cls`,
// bare `${tag}`) straight into selectors — but those identifiers can carry CSS
// metacharacters that css-select mis-parses or THROWS on: a JSF/PrimeFaces id like
// `form:results:0:link` (`:results` read as a pseudo-class), an auto-generated
// numeric id like `42` (a CSS ident can't start with a digit), or a namespaced
// custom-element tag like `my:widget`. Escaping makes every emitted identifier a
// valid CSS ident, so the healed selector both survives the cascade AND actually
// resolves at replay (in cheerio AND a real browser — the output matches the
// browser's native `CSS.escape`). For ordinary identifiers (`div`, `amt`,
// `product-card`) it is a no-op.
function cssEscapeIdent(value: string): string {
  let out = "";
  const len = value.length;
  const firstCode = value.charCodeAt(0);
  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i);
    if (c === 0x0000) {
      out += "�"; // NULL → U+FFFD REPLACEMENT CHARACTER
      continue;
    }
    if (
      (c >= 0x0001 && c <= 0x001f) ||
      c === 0x007f ||
      (i === 0 && c >= 0x0030 && c <= 0x0039) || // leading digit
      (i === 1 && c >= 0x0030 && c <= 0x0039 && firstCode === 0x002d) // digit after a leading '-'
    ) {
      out += "\\" + c.toString(16) + " "; // hex escape, space-terminated
      continue;
    }
    if (i === 0 && c === 0x002d && len === 1) {
      out += "\\" + value.charAt(i); // a lone '-'
      continue;
    }
    if (
      c >= 0x0080 ||
      c === 0x002d || // -
      c === 0x005f || // _
      (c >= 0x0030 && c <= 0x0039) || // 0-9
      (c >= 0x0041 && c <= 0x005a) || // A-Z
      (c >= 0x0061 && c <= 0x007a) // a-z
    ) {
      out += value.charAt(i);
      continue;
    }
    out += "\\" + value.charAt(i); // any other char → backslash-escape
  }
  return out;
}

// A class token safe to drop into a bare `.token` selector: a CSS identifier
// (letter/underscore/hyphen start, then word chars/hyphens) with no `:` or `/`
// that css-select would mis-parse. Excludes Tailwind utilities like `md:flex`.
function isSafeClassToken(token: string): boolean {
  return /^-?[A-Za-z_][A-Za-z0-9_-]*$/.test(token);
}

// Positional selector for `el`: `tag:nth-of-type(k)` steps walked up from the
// element until the chain is unique, anchoring on the nearest ancestor with an
// id when there is one. Returns undefined when no unique chain is found.
function positionalSelector($: CheerioAPI, el: Element): string | undefined {
  const steps: string[] = [];
  let cur: Element | undefined = el;
  let hops = 0;
  while (cur && hops < 12) {
    const parent = parentElement(cur);
    const tag = cssEscapeIdent(tagOf(cur));
    const id = cur !== el ? attr(cur, "id") : undefined;
    if (id) {
      steps.unshift(`#${cssEscapeIdent(id)}`);
    } else {
      steps.unshift(parent ? `${tag}:nth-of-type(${positionOf(cur) + 1})` : tag);
    }
    const sel = steps.join(" > ");
    if (uniqueMatchCount($, sel) === 1) return sel;
    if (id || !parent) return undefined;
    cur = parent;
    hops++;
  }
  return undefined;
}

// Build a stable selector for a recovered element. Mirrors Ghost's f() helper:
// prefer #id, then data-* hooks, then aria-label, then a unique class selector.
// Every emitted selector should match exactly this one element: a hook or class
// shared by several elements falls through, then a positional chain, and only
// as a last resort the bare tag (callers check the match count).
function buildSelector($: CheerioAPI, el: Element): string {
  const tag = tagOf(el);
  // The tag name is dropped into every type-selector position below; a namespaced
  // custom element (`<my:widget>`) would otherwise emit `my:widget...`, which
  // css-select reads as a pseudo-class and throws on. Escape it once up front.
  const escTag = cssEscapeIdent(tag);
  const id = attr(el, "id");
  if (id) return `#${cssEscapeIdent(id)}`;
  const hooks: string[] = [];
  const testid = attr(el, "data-testid");
  if (testid) hooks.push(`${escTag}[data-testid="${escapeAttrValue(testid)}"]`);
  const dataId = attr(el, "data-id");
  if (dataId) hooks.push(`${escTag}[data-id="${escapeAttrValue(dataId)}"]`);
  const aria = attr(el, "aria-label");
  if (aria) hooks.push(`${escTag}[aria-label="${escapeAttrValue(aria)}"]`);
  for (const sel of hooks) if (uniqueMatchCount($, sel) === 1) return sel;
  // Only class tokens that are bare CSS identifiers are usable in a `.class`
  // selector. Tailwind-style utilities (`md:flex`, `w-1/2`, `hover:bg-blue`)
  // carry `:` / `/`, which css-select reads as a pseudo-class / combinator and
  // THROWS on (`Unknown pseudo-class :flex`) — crashing the heal cascade here and
  // the stored selector later in resolveSelector. Drop them; never bake one in.
  const cls = (attr(el, "class") ?? "").trim().split(/\s+/).filter(isSafeClassToken);
  if (cls.length) {
    const sel = `${escTag}.${cls.join(".")}`;
    if (uniqueMatchCount($, sel) === 1) return sel;
  }
  if (uniqueMatchCount($, escTag) === 1) return escTag;
  return positionalSelector($, el) ?? hooks[0] ?? escTag;
}

// Confidence cap for a heal whose evidence is ambiguous (several elements fit
// equally well). Kept below the default extract floor (0.7) on purpose.
const AMBIGUOUS_CONFIDENCE = 0.5;

// Superseded values. A text-hash match is strong evidence of identity for stable
// text (a name, a headline) but not for a volatile value: when a sale redesign
// keeps the old price on the page as a struck-through "was" price, the stored
// text hash lands on THAT element, and the cascade would confidently return the
// stale value (pdp-price-changed). Elements marked as a previous value — <s>,
// <del>, <strike>, a line-through style, or class/id tokens such as `was`, `old`,
// `compare`, `rrp` — are therefore not trusted as the field itself.
const SUPERSEDED_TAGS = new Set(["s", "del", "strike"]);
const SUPERSEDED_TOKENS = new Set([
  "was", "old", "original", "orig", "compare", "compareat", "strike", "strikethrough", "struck",
  "crossed", "previous", "prev", "rrp", "msrp", "before",
]);

function marksSuperseded(el: Element): boolean {
  if (SUPERSEDED_TAGS.has(tagOf(el))) return true;
  if (/line-through/i.test(attr(el, "style") ?? "")) return true;
  const tokens = `${attr(el, "class") ?? ""} ${attr(el, "id") ?? ""}`.toLowerCase().split(/[^a-z0-9]+/);
  return tokens.some((t) => SUPERSEDED_TOKENS.has(t));
}

// The element, or one of its two nearest ancestors, marks a previous value.
function isSuperseded(el: Element): boolean {
  let cur: Element | undefined = el;
  for (let hops = 0; cur && hops < 3; hops++) {
    if (marksSuperseded(cur)) return true;
    cur = parentElement(cur);
  }
  return false;
}

// Shape of a short value: digits collapsed, so "$120.00" and "$84.00" share
// "$9.9" while "4.6 stars" or "Only 3 left" do not. Null for non-numeric text.
function valueShape(text: string): string | null {
  const t = text.replace(/\s+/g, " ").trim();
  if (!/\d/.test(t) || t.length > 40) return null;
  return t.replace(/\d+/g, "9");
}

// Given a superseded element that carries the stored value, find the CURRENT
// value it was paired with: the one element near it (same parent, else
// grandparent) whose text has the same value shape but a different value and
// is not itself superseded. Confidence is that element's structural match plus a
// bonus for the verified pairing (shape agreement with the stored value), capped
// below a direct match. Several candidates, or none, mean we cannot tell.
function currentCounterpart(
  $: CheerioAPI,
  stale: Element,
  fp: Fingerprint,
): { el: Element; confidence: number } | null {
  const staleText = $(stale).text().replace(/\s+/g, " ").trim();
  const shape = valueShape(staleText);
  if (!shape) return null;
  let scope = parentElement(stale);
  for (let level = 0; scope && level < 2; level++) {
    const matches = ($(scope).find("*").toArray() as Element[]).filter((el) => {
      if (el === stale || isDescendantOf(el, stale) || isDescendantOf(stale, el)) return false;
      if (isSuperseded(el)) return false;
      const text = $(el).text().replace(/\s+/g, " ").trim();
      return text !== staleText && valueShape(text) === shape;
    });
    const inner = matches.filter((el) => !matches.some((o) => o !== el && isDescendantOf(o, el)));
    if (inner.length > 1) return null;
    const found = inner[0];
    if (found) {
      const confidence = Math.min(scoreCandidate($, found, fp) + 0.15, 0.85);
      return { el: found, confidence };
    }
    scope = parentElement(scope);
  }
  return null;
}

export function healSelector($: CheerioAPI, input: HealInput): HealResult | null {
  const baseTag = baseTagOf(input.primary.selector);
  // NOTE: cheerio has no visibility/getBoundingClientRect, so every parsed
  // element is a candidate — we skip the browser-only visibility filter here.
  // This is the cheerio-vs-browser divergence from Ghost.
  const candidates = $(baseTag).toArray() as Element[];

  // a) by_fingerprint. Confidence is the match score itself (0..1), capped when
  // the runner-up scores within 0.1 of the winner (ambiguous structure). A
  // structural-only match (no text-hash agreement) tops out at 0.65, below the
  // default extract floor, so it never fills a field on its own.
  if (input.fingerprint) {
    const fp = parseFingerprint(input.fingerprint);
    const rank = (pool: Element[]) => {
      let best: Element | null = null;
      let bestScore = -1;
      let runnerUp = -1;
      for (const el of pool) {
        const score = scoreCandidate($, el, fp);
        if (score > bestScore) {
          runnerUp = bestScore;
          bestScore = score;
          best = el;
        } else if (score > runnerUp) {
          runnerUp = score;
        }
      }
      return { best, bestScore, runnerUp };
    };
    let ranked = rank(candidates);
    // The redesign may have changed the subject's tag; retry with the tag the
    // fingerprint recorded.
    const leafTag = fp.tagPath.split("/").pop() ?? "";
    if (ranked.bestScore < 0.5 && /^[a-z][\w-]*$/.test(leafTag) && leafTag !== baseTag) {
      ranked = rank($(leafTag).toArray() as Element[]);
    }
    const { best, bestScore, runnerUp } = ranked;
    // The stored text now sits on a previous-value element (a struck-through
    // "was" price): heal to its current counterpart, or report low confidence.
    // Skipped when the field itself was recorded on a <s>/<del> element.
    if (
      best && bestScore >= 0.5 && fp.textHash !== "00000000" && !SUPERSEDED_TAGS.has(leafTag) &&
      computeFingerprint($, best).textHash === fp.textHash && isSuperseded(best)
    ) {
      const current = currentCounterpart($, best, fp);
      if (current) return { strategy: "by_fingerprint", selector: buildSelector($, current.el), confidence: current.confidence };
      return { strategy: "by_fingerprint", selector: buildSelector($, best), confidence: AMBIGUOUS_CONFIDENCE };
    }
    if (best && bestScore >= 0.5) {
      let confidence = Math.min(bestScore, 0.95);
      if (runnerUp >= bestScore - 0.1) confidence = Math.min(confidence, AMBIGUOUS_CONFIDENCE);
      return { strategy: "by_fingerprint", selector: buildSelector($, best), confidence };
    }
  }

  // b) text_match. An element whose whole text equals the hint beats one that
  // merely contains it; several equally good matches are ambiguous.
  if (input.textHint && normText(input.textHint)) {
    const hint = normText(input.textHint);
    const inner = innermostMatches(candidates, (e) => normText($(e).text()).includes(hint));
    const exact = inner.filter((e) => normText($(e).text()) === hint);
    const pool = exact.length ? exact : inner;
    const el = pool[0];
    if (el) {
      const confidence = pool.length === 1 ? 0.8 : AMBIGUOUS_CONFIDENCE;
      return { strategy: "text_match", selector: buildSelector($, el), confidence };
    }
  }

  // c) aria_fuzzy
  if (input.ariaHint && normText(input.ariaHint)) {
    const hint = normText(input.ariaHint);
    const inner = innermostMatches(candidates, (e) => normText(attr(e, "aria-label") ?? "").includes(hint));
    const el = inner[0];
    if (el) {
      const confidence = inner.length === 1 ? 0.85 : AMBIGUOUS_CONFIDENCE;
      return { strategy: "aria_fuzzy", selector: buildSelector($, el), confidence };
    }
  }

  // d) sibling_proximity — a guess (first element of the subject tag). Its
  // confidence sits below the extract floor, so it is reported but never used
  // to fill a field by runExtractTool.
  const first = candidates[0];
  if (baseTag !== "*" && first) {
    return { strategy: "sibling_proximity", selector: buildSelector($, first), confidence: 0.4 };
  }

  return null;
}
