/**
 * Mechanical verification of an LLM label against the page's own visible text.
 * Independent of packages/. Whitespace/case/quote-normalised substring checks only.
 */
import { load } from "cheerio";
import type { RawSnapshot } from "../live/corpus.js";
import { extractJsonLd, visibleLines } from "./views.js";

export interface RawLabel {
  blocked: boolean;
  hasMainContent: boolean;
  key: string[];
  boilerplate: string | null;
  needle: string | null;
  expectSuccess: boolean;
  fields: Record<string, string>;
}

export interface VerifiedLabel extends RawLabel {
  /** blocked is consistent with how much non-chrome text the page has. */
  blockConsistent: boolean;
}

/** blocked=false needs at least this many chars of non-chrome visible text. */
export const MIN_MAIN_CHARS = 400;
/** blocked=true on a page with an HTTP error status may still carry up to this much text (error pages). */
export const MAX_BLOCKED_ERROR_PAGE_CHARS = 1_500;

export function norm(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/…/g, "...")
    .replace(/[\s ​]+/g, " ")
    .trim()
    .toLowerCase();
}

interface Ctx { full: string; main: string; mainLen: number; ld: Array<Record<string, unknown>> }
const cache = new WeakMap<RawSnapshot, Ctx>();

function ctxOf(raw: RawSnapshot): Ctx {
  const hit = cache.get(raw);
  if (hit) return hit;
  const htmls = [raw.html, raw.rendered?.html].filter((h): h is string => !!h);
  const fullParts: string[] = [];
  const mainParts: string[] = [];
  let mainLen = 0;
  const ld: Array<Record<string, unknown>> = [];
  for (const h of htmls) {
    const lines = visibleLines(h, true);
    const main = lines.filter((l) => !l.startsWith("[chrome] ")).join(" ");
    const all = lines.map((l) => l.replace(/^\[chrome\] /, "")).join(" ");
    fullParts.push(all, load(h)("title").first().text());
    mainParts.push(main);
    mainLen = Math.max(mainLen, norm(main).length);
    ld.push(...extractJsonLd(h));
  }
  const c = { full: norm(fullParts.join(" \n ")), main: norm(mainParts.join(" \n ")), mainLen, ld };
  cache.set(raw, c);
  return c;
}

/** Chars of non-chrome visible text (max over the plain and rendered HTML). */
export function mainTextLength(raw: RawSnapshot): number {
  return ctxOf(raw).mainLen;
}

const FIELD_PROPS: Record<string, string[]> = {
  title: ["name", "headline", "title"], name: ["name", "headline"], headline: ["headline", "name"],
  price: ["price", "lowPrice"], author: ["author", "creator"], byline: ["author", "creator"],
  date: ["datePublished", "datePosted", "dateCreated"], published: ["datePublished"], posted: ["datePosted"],
  company: ["hiringOrganization"], employer: ["hiringOrganization"], brand: ["brand"],
  location: ["jobLocation"], sku: ["sku"],
};

function candidates(v: unknown, out: string[], depth = 0): void {
  if (depth > 5) return;
  if (typeof v === "string" || typeof v === "number") out.push(String(v));
  else if (Array.isArray(v)) v.forEach((x) => candidates(x, out, depth + 1));
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) if (!k.startsWith("@")) candidates(x, out, depth + 1);
  }
}

function collect(node: unknown, prop: string, out: string[], depth = 0): void {
  if (depth > 8 || !node || typeof node !== "object") return;
  if (Array.isArray(node)) { node.forEach((x) => collect(x, prop, out, depth + 1)); return; }
  for (const [k, v] of Object.entries(node)) {
    if (k === prop) candidates(v, out);
    else collect(v, prop, out, depth + 1);
  }
}

function num(s: string): number | null {
  const m = /^\D{0,4}(\d[\d,]*(?:\.\d+)?)\D{0,4}$/.exec(s.trim());
  return m ? Number(m[1]!.replace(/,/g, "")) : null;
}

/**
 * Does the field value agree with JSON-LD? undefined when JSON-LD has no matching
 * property for this field name (nothing to cross-check).
 */
export function jsonLdMatches(ld: Array<Record<string, unknown>>, field: string, value: string): boolean | undefined {
  const f = field.trim();
  const props = [...(FIELD_PROPS[f.toLowerCase()] ?? []), f];
  const cands: string[] = [];
  for (const p of new Set(props)) collect(ld, p, cands);
  if (cands.length === 0) return undefined;
  const v = norm(value);
  const vn = /price|cost|salary/i.test(f) ? num(value) : null;
  return cands.some((c) => {
    const cn = norm(c);
    if (!cn) return false;
    if (cn === v || (cn.length >= 3 && v.includes(cn)) || (v.length >= 3 && cn.includes(v))) return true;
    return vn !== null && num(c) === vn;
  });
}

const has = (hay: string, s: string | null | undefined): s is string => !!s && norm(s).length > 0 && hay.includes(norm(s));

export function verifyLabel(raw: RawSnapshot, label: RawLabel): VerifiedLabel {
  const c = ctxOf(raw);
  const status = raw.rendered?.status ?? raw.status;
  const blockConsistent = label.blocked
    ? c.mainLen < MIN_MAIN_CHARS || (c.mainLen < MAX_BLOCKED_ERROR_PAGE_CHARS && (raw.status >= 400 || status >= 400))
    : c.mainLen >= MIN_MAIN_CHARS;
  const seen = new Set<string>();
  const key = label.key
    .map((k) => k.trim())
    .filter((k) => {
      const n = norm(k);
      if (!n || seen.has(n) || !c.main.includes(n)) return false;
      seen.add(n);
      return true;
    });
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(label.fields)) {
    if (typeof v !== "string" || !has(c.full, v)) continue;
    if (jsonLdMatches(c.ld, k, v) === false) continue;
    fields[k] = v.trim();
  }
  return {
    ...label,
    blockConsistent,
    key,
    boilerplate: has(c.full, label.boilerplate) ? label.boilerplate!.trim() : null,
    needle: has(c.full, label.needle) ? label.needle!.trim() : null,
    fields,
  };
}
