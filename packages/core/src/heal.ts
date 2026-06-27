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

// Leading tag of a CSS selector, e.g. "li.item" -> "li", "#id" -> "*".
function baseTagOf(selector: string): string {
  const m = selector.trim().match(/^([a-zA-Z][\w-]*)/);
  return m?.[1] ? m[1].toLowerCase() : "*";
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

// Among the candidates satisfying `pred`, return the MOST SPECIFIC match: the one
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
function mostSpecificMatch(
  candidates: Element[],
  pred: (el: Element) => boolean,
): Element | undefined {
  const matches = candidates.filter(pred);
  if (matches.length <= 1) return matches[0];
  return (
    matches.find((el) => !matches.some((other) => other !== el && isDescendantOf(other, el))) ??
    matches[0]
  );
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

// Build a stable selector for a recovered element. Mirrors Ghost's f() helper:
// prefer #id, then data-* hooks, then aria-label, then a unique class selector,
// else the bare tag.
function buildSelector($: CheerioAPI, el: Element): string {
  const tag = tagOf(el);
  // The tag name is dropped into every type-selector position below; a namespaced
  // custom element (`<my:widget>`) would otherwise emit `my:widget...`, which
  // css-select reads as a pseudo-class and throws on. Escape it once up front.
  const escTag = cssEscapeIdent(tag);
  const id = attr(el, "id");
  if (id) return `#${cssEscapeIdent(id)}`;
  const testid = attr(el, "data-testid");
  if (testid) return `${escTag}[data-testid="${escapeAttrValue(testid)}"]`;
  const dataId = attr(el, "data-id");
  if (dataId) return `${escTag}[data-id="${escapeAttrValue(dataId)}"]`;
  const aria = attr(el, "aria-label");
  if (aria) return `${escTag}[aria-label="${escapeAttrValue(aria)}"]`;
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
  return escTag;
}

export function healSelector($: CheerioAPI, input: HealInput): HealResult | null {
  const baseTag = baseTagOf(input.primary.selector);
  // NOTE: cheerio has no visibility/getBoundingClientRect, so every parsed
  // element is a candidate — we skip the browser-only visibility filter here.
  // This is the cheerio-vs-browser divergence from Ghost.
  const candidates = $(baseTag).toArray() as Element[];

  // a) by_fingerprint
  if (input.fingerprint) {
    const fp = parseFingerprint(input.fingerprint);
    let best: Element | null = null;
    let bestScore = -1;
    for (const el of candidates) {
      const score = scoreCandidate($, el, fp);
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    if (best && bestScore >= 0.5) {
      return {
        strategy: "by_fingerprint",
        selector: buildSelector($, best),
        confidence: Math.min(bestScore * 0.8, 0.65),
      };
    }
  }

  // b) text_match
  if (input.textHint) {
    const hint = input.textHint.toLowerCase();
    const el = mostSpecificMatch(candidates, (e) => $(e).text().toLowerCase().includes(hint));
    if (el) {
      return { strategy: "text_match", selector: buildSelector($, el), confidence: 0.8 };
    }
  }

  // c) aria_fuzzy
  if (input.ariaHint) {
    const hint = input.ariaHint.toLowerCase();
    const el = mostSpecificMatch(candidates, (e) => (attr(e, "aria-label") ?? "").toLowerCase().includes(hint));
    if (el) {
      return { strategy: "aria_fuzzy", selector: buildSelector($, el), confidence: 0.85 };
    }
  }

  // d) sibling_proximity
  const first = candidates[0];
  if (baseTag !== "*" && first) {
    return { strategy: "sibling_proximity", selector: buildSelector($, first), confidence: 0.4 };
  }

  return null;
}
