import * as cheerio from "./cheerio.js";
import type { CheerioAPI } from "cheerio";
import type { SelectorSet, Template, ToolDef } from "@hypercrawl/shared";
import { resolveSelector } from "./selector.js";
import { healSelector, computeFingerprint, fingerprintString, type HealInput, type HealStrategy } from "./heal.js";
import { htmlToMarkdown } from "./markdown.js";
import { extractEmbeddedData, type EmbeddedDataRecord } from "./hydration.js";
import { detectFramework, type Framework, type DataHint } from "./framework.js";
import { reuseDecision, structureReuseEnabled, toolSelectors, type ReuseDecisionKind } from "./dom-structure.js";

// A field whose stored selector broke but was recovered by the heal cascade.
export interface HealedField {
  selector: string;
  strategy: HealStrategy;
  confidence: number;
}

// A field whose stored selector broke and whose heal candidate was NOT trusted
// enough to fill it. The field is also listed in `misses`.
export interface AbstainedField extends HealedField {
  reason: "below_confidence_floor" | "not_unique";
  // Elements the healed selector matched on this page.
  matches: number;
}

export interface ExtractResult {
  fields: Record<string, string[]>;
  misses: string[];
  // Fields recovered by the self-heal cascade after their stored selector
  // missed. Empty when nothing needed healing.
  healed: Record<string, HealedField>;
  // Fields the heal cascade proposed a candidate for but which were left
  // empty instead of guessed (low confidence, or a non-unique match for a
  // single-value field). Optional so older cached results still type-check.
  abstained?: Record<string, AbstainedField>;
  // Present only when the tool carries a stored structure fingerprint and the
  // structure check ran: what the page's structure said about reusing the tool.
  // Advisory: the tool runs regardless.
  structure?: { decision: ReuseDecisionKind; similarity: number; reason: string };
}

export interface ExtractOptions {
  // Minimum heal confidence required to fill a field (0..1). Defaults to
  // HYPERCRAWL_HEAL_MIN_CONFIDENCE, else 0.7. 0 disables the floor.
  minHealConfidence?: number;
  // Consult the tool's stored structure fingerprint before running it. Defaults to
  // HYPERCRAWL_STRUCTURE_REUSE (on); false = always run the tool, as before.
  structureReuse?: boolean;
}

export const DEFAULT_HEAL_MIN_CONFIDENCE = 0.7;

// Resolve the heal confidence floor from the environment
// (HYPERCRAWL_HEAL_MIN_CONFIDENCE), falling back to 0.7 on unset/invalid.
export function healMinConfidence(env: Record<string, string | undefined> = process.env): number {
  const raw = env.HYPERCRAWL_HEAL_MIN_CONFIDENCE;
  if (raw === undefined || raw.trim() === "") return DEFAULT_HEAL_MIN_CONFIDENCE;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) return DEFAULT_HEAL_MIN_CONFIDENCE;
  return n;
}

export interface PageData {
  markdown: string;
  embedded: EmbeddedDataRecord[];
  frameworks: Framework[];
  dataHints: DataHint[];
}

// Surface the data BEHIND the page in one pass: the rendered markdown (what the
// front-end shows) alongside the embedded JSON payloads and framework signals
// (the data the page hydrates from). Lets callers scrape the structured source
// instead of re-parsing scraped text.
export function extractPageData(html: string): PageData {
  const { frameworks, dataHints } = detectFramework(html);
  return {
    markdown: htmlToMarkdown(html),
    embedded: extractEmbeddedData(html),
    frameworks,
    dataHints,
  };
}

// Collect non-empty trimmed text from every element a selector matches.
// A malformed selector (css-select throws) yields nothing.
function textValues($: CheerioAPI, selector: string): string[] {
  try {
    return $(selector)
      .map((_, el) => $(el).text().trim())
      .get()
      .filter((t) => t.length > 0);
  } catch {
    return [];
  }
}

function matchCount($: CheerioAPI, selector: string): number {
  try {
    return $(selector).length;
  } catch {
    return 0;
  }
}

// Translate a stored SelectorSet into the heal cascade's input. The fingerprint
// hint comes from whichever selector in the set carries one (primary first);
// text/aria hints are captured per field at generation time.
function healInputFromSet(set: SelectorSet): HealInput {
  const fingerprint = set.primary.fingerprint ?? set.fallbacks.find((f) => f.fingerprint)?.fingerprint;
  return {
    primary: { selector: set.primary.selector, method: set.primary.method },
    fallbacks: set.fallbacks.map((f) => ({ selector: f.selector, method: f.method })),
    ...(fingerprint ? { fingerprint } : {}),
    ...(set.textHint ? { textHint: set.textHint } : {}),
    ...(set.ariaHint ? { ariaHint: set.ariaHint } : {}),
  };
}

export function runExtractTool(tool: ToolDef, html: string, opts: ExtractOptions = {}): ExtractResult {
  // Structure check first (cheap, no parse5 tree): a tool stored with a fingerprint gets a
  // reuse / heal / regenerate decision that rides along in the result. It is advisory: the tool
  // always runs (the heal cascade can rescue a restyled page that scores "regenerate"), and
  // callers use the decision to skip verification (reuse) or go straight to regeneration.
  // Old tools have no fingerprint and take exactly the path below.
  let structure: ExtractResult["structure"];
  const stored = "structure" in tool._ghost_meta ? tool._ghost_meta.structure : undefined;
  if (stored && (opts.structureReuse ?? structureReuseEnabled())) {
    try {
      const d = reuseDecision(stored, html, toolSelectors(tool));
      structure = { decision: d.decision, similarity: Number(d.similarity.toFixed(3)), reason: d.reason };
    } catch {
      structure = undefined; // never let the check break extraction
    }
  }
  const result = runSelectors(tool, html, opts);
  return structure ? { ...result, structure } : result;
}

function runSelectors(tool: ToolDef, html: string, opts: ExtractOptions): ExtractResult {
  const $ = cheerio.load(html);
  const fields: Record<string, string[]> = {};
  const misses: string[] = [];
  const healed: Record<string, HealedField> = {};
  const abstained: Record<string, AbstainedField> = {};
  const floor = opts.minHealConfidence ?? healMinConfidence();

  // Only selector-based ghost meta carries DOM selectors; api/hydration metas
  // have nothing to resolve here.
  if (!("selectors" in tool._ghost_meta)) {
    return { fields, misses, healed, abstained };
  }

  for (const [field, set] of Object.entries(tool._ghost_meta.selectors)) {
    const resolved = resolveSelector($, set);
    if (resolved.matched) {
      fields[field] = textValues($, resolved.selector);
      continue;
    }

    // Stored selector(s) broke — likely a site redesign. Before recording a
    // miss, try the structural heal cascade. A heal only fills the field when
    // it is confident (>= floor) and, for a single-value field, its selector
    // matches exactly one element; otherwise we abstain rather than return
    // plausible-looking garbage. A healed selector that matches only empty
    // elements is not a recovery either.
    const heal = healSelector($, healInputFromSet(set));
    if (heal) {
      const info: HealedField = { selector: heal.selector, strategy: heal.strategy, confidence: heal.confidence };
      const count = matchCount($, heal.selector);
      if (heal.confidence < floor) {
        abstained[field] = { ...info, reason: "below_confidence_floor", matches: count };
      } else if (set.multiple !== true && count !== 1) {
        abstained[field] = { ...info, reason: "not_unique", matches: count };
      } else {
        const values = textValues($, heal.selector);
        if (values.length > 0) {
          fields[field] = values;
          healed[field] = info;
          continue;
        }
      }
    }
    misses.push(field);
  }
  return { fields, misses, healed, abstained };
}

// ---------------------------------------------------------------------------
// Extract-tool routing: choose which stored selector tool to run for a URL.

function pathSegments(path: string): string[] {
  return path.split(/[?#]/)[0]!.split("/").filter((seg) => seg.length > 0);
}

// Path part of a stored url_pattern ("host/a/b" or "/a/b" or a full URL).
function patternPath(pattern: string): string {
  const p = pattern.trim().replace(/^[a-z]+:\/\//i, "");
  if (p.startsWith("/")) return p;
  const slash = p.indexOf("/");
  return slash < 0 ? "/" : p.slice(slash);
}

function patternHost(pattern: string): string | undefined {
  const p = pattern.trim().replace(/^[a-z]+:\/\//i, "");
  if (p.startsWith("/")) return undefined;
  const host = p.split("/")[0]!.toLowerCase();
  return host || undefined;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A path segment that looks like an identifier (numeric id, uuid, hex hash or
// slug), i.e. one that varies between pages built from the same template.
export function isVariableSegment(seg: string): boolean {
  let s: string;
  try {
    s = decodeURIComponent(seg);
  } catch {
    s = seg;
  }
  if (/^\d+$/.test(s)) return true;
  if (UUID_RE.test(s)) return true;
  if (/^[0-9a-f]{8,}$/i.test(s) && /\d/.test(s)) return true;
  // slugs: words joined by - or _ ("blue-widget-xl", "post_123"), or any
  // token mixing letters and digits ("B07XJ8C8F5", "item42").
  if (/^[\w.~-]+$/.test(s) && /[-_]/.test(s) && s.length >= 3) return true;
  if (/\d/.test(s) && /[a-z]/i.test(s) && s.length >= 4) return true;
  return false;
}

function isWildcardSegment(seg: string): boolean {
  return seg === "*" || /^:[\w-]+$/.test(seg) || /^\{[\w-]+\}$/.test(seg);
}

/**
 * Score how well a stored url_pattern matches a URL's path:
 *   3 — exact path match
 *   2 — path-template match (same segment count; differing segments are
 *       wildcards in the pattern — `*`, `:id`, `{slug}` — or identifier-like on
 *       both sides: numeric, uuid, hex, slug). A trailing `**` matches the rest.
 *   0 — no match (including a pattern for a different host).
 */
export function matchUrlPattern(pattern: string, url: string): number {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 0;
  }
  const host = patternHost(pattern);
  if (host && host !== u.hostname.toLowerCase()) return 0;
  const pat = pathSegments(patternPath(pattern));
  const path = pathSegments(u.pathname);
  const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (pat.length === path.length && pat.every((seg, i) => eq(seg, path[i]!))) return 3;
  const restIdx = pat.indexOf("**");
  const fixed = restIdx >= 0 ? pat.slice(0, restIdx) : pat;
  if (restIdx >= 0 ? path.length < fixed.length : path.length !== pat.length) return 0;
  for (let i = 0; i < fixed.length; i++) {
    const p = fixed[i]!;
    const v = path[i]!;
    if (eq(p, v) || isWildcardSegment(p)) continue;
    if (isVariableSegment(p) && isVariableSegment(v)) continue;
    return 0;
  }
  return 2;
}

/**
 * Selector-based extract tools for a URL, best first: tools whose url_pattern
 * matches the path exactly, then by path template, then (fallback) the rest of
 * the domain's selector tools in stored order.
 */
export function rankExtractTools(templates: Template[], url: string): ToolDef[] {
  const scored: { tool: ToolDef; score: number; idx: number }[] = [];
  let idx = 0;
  for (const t of templates) {
    for (const tool of t.tools) {
      const meta = tool._ghost_meta;
      if (!("selectors" in meta) || meta.type !== "extract") continue;
      const score = Math.max(matchUrlPattern(meta.url_pattern, url), matchUrlPattern(t.url_pattern, url));
      scored.push({ tool, score, idx: idx++ });
    }
  }
  return scored.sort((a, b) => b.score - a.score || a.idx - b.idx).map((s) => s.tool);
}

/**
 * Whether an extract result is good enough to use: at least one field resolved
 * and no more than half of the tool's fields missed. A tool whose fields mostly
 * fail to resolve is the wrong tool for this page (or the page was redesigned
 * past recovery) and should not answer.
 */
export function isExtractResultUsable(r: ExtractResult): boolean {
  const resolved = Object.values(r.fields).filter((v) => v.length > 0).length;
  const total = Object.keys(r.fields).length + r.misses.length;
  return resolved > 0 && r.misses.length * 2 <= total;
}

// ---------------------------------------------------------------------------
// Page probing for selector validation (used by toolgen at generation time).

export interface SelectorProbe {
  // Elements the selector matches (0 for a malformed selector).
  count: number;
  // Matches whose trimmed text is non-empty.
  withText: number;
  // css-select threw on the selector.
  invalid: boolean;
}

export interface HealHints {
  // Structural fingerprint of the first match (fingerprintString format).
  fingerprint: string;
  // Whitespace-collapsed visible text of the first match, up to 80 chars.
  textHint?: string;
  // aria-label of the first match, when present.
  ariaHint?: string;
}

export interface PageProbe {
  probe(selector: string): SelectorProbe;
  // Heal hints for the first element the selector matches, or undefined.
  hints(selector: string): HealHints | undefined;
}

/** Parse a page once and answer selector match / heal-hint questions about it. */
export function probePage(html: string): PageProbe {
  const $ = cheerio.load(html);
  return {
    probe(selector) {
      try {
        const els = $(selector);
        let withText = 0;
        els.each((_, el) => {
          if ($(el).text().trim().length > 0) withText++;
        });
        return { count: els.length, withText, invalid: false };
      } catch {
        return { count: 0, withText: 0, invalid: true };
      }
    },
    hints(selector) {
      let el: ReturnType<typeof $>[number] | undefined;
      try {
        el = $(selector).get(0);
      } catch {
        return undefined;
      }
      if (!el || el.type !== "tag") return undefined;
      const fingerprint = fingerprintString(computeFingerprint($, el));
      const text = $(el).text().replace(/\s+/g, " ").trim().slice(0, 80);
      const aria = (el.attribs?.["aria-label"] ?? "").trim();
      return {
        fingerprint,
        ...(text ? { textHint: text } : {}),
        ...(aria ? { ariaHint: aria } : {}),
      };
    },
  };
}
