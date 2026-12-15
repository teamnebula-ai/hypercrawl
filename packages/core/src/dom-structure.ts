import * as cheerio from "./cheerio.js";
import type { ToolDef } from "@hypercrawl/shared";

/**
 * DOM structure fingerprint: decides, BEFORE running a stored learned tool,
 * whether the page still has the shape the tool was learned on.
 *
 * content-hash.ts changes whenever any text changes, so it cannot say "same
 * template, new content". This module hashes the page's STRUCTURE only:
 *   - kept: tag names, nesting, id, role, input type, data-* attribute NAMES,
 *     class tokens (digits and hash-like tokens normalised, state toggles such
 *     as `active` dropped);
 *   - ignored: text, attribute values, comments, head, script / style /
 *     noscript / template, svg internals, br, and inline formatting tags
 *     (b, i, em, ... are transparent: their children join the parent);
 *   - consecutive sibling subtrees with the same hash collapse to one, so a
 *     list of 12 cards and a list of 20 cards of the same shape are equal.
 *
 * Output (`StructureFingerprint`) is small and JSON-safe: the root hash, a
 * bottom-k sketch of the subtree-hash set (similarity estimate), up to
 * MAX_REGIONS named regions (per-region hashes, to say which part changed) and,
 * optionally, per-selector dependencies (the subtree + ancestor chain each
 * selector's matches live in), so a tool is judged by ITS regions.
 */

export interface StructureFingerprint {
  v: 1;
  /** Hash of the whole skeleton; equal roots mean identical structure. */
  root: string;
  /** Structural node count (after collapsing and ignoring). */
  nodes: number;
  /** [path, subtree hash, node count] for up to MAX_REGIONS large subtrees, document order. */
  regions: Array<[string, string, number]>;
  /** Comma-joined base36 32-bit values: the SKETCH_SIZE smallest subtree hashes. */
  sketch: string;
  /** selector -> [subtree hash, ancestor-chain hash] of each region its matches live in. */
  deps?: Record<string, Array<[string, string]>>;
}

export type ReuseDecisionKind = "reuse" | "heal" | "regenerate";

export interface StructureDiff {
  /** 0..1, estimated Dice similarity of the subtree-hash sets; 1 = identical structure. */
  similarity: number;
  /** Regions of `a` whose subtree is not present in `b`. */
  changedRegions: string[];
  /** Regions of `b` whose subtree is not present in `a`. */
  addedRegions: string[];
}

export interface ReuseResult extends StructureDiff {
  decision: ReuseDecisionKind;
  reason: "identical" | "tool_regions_unchanged" | "tool_regions_changed" | "similar" | "moderate_change" | "large_change";
  /** Tool dependency regions checked / found unchanged (absent without stored deps). */
  depsChecked?: number;
  depsUnchanged?: number;
}

// ---------------------------------------------------------------------------
// Thresholds, tuned on the dev corpus with bench/exp/structure-eval.ts (docs/prd/10x-phase6-f4.md).
// Cross-page tests (a selector learned on page A, judged on same-template page B, no stored tool
// regions): reuse at >= 0.90 was never wrong (0 of 20), at 0.80 it was wrong 3 times in 65. 0.95
// keeps a margin. Below 0.30 a stored tool that still works is rare (1 in 99 same-template
// cases), above it the tool is worth running with the heal cascade.

/** Whole-page similarity at or above which the structure counts as unchanged (only used when no tool regions are known). */
export const REUSE_MIN_SIMILARITY = 0.95;
/** Below REUSE_MIN_SIMILARITY but at or above this, run the tool with healing; below it, regenerate. */
export const HEAL_MIN_SIMILARITY = 0.3;

/** A subtree with at least this many structural nodes can be a named region. */
export const REGION_MIN_NODES = 6;
/** Regions are only taken from this depth and above (body is depth 0). */
export const REGION_MAX_DEPTH = 8;
export const MAX_REGIONS = 64;
/** A selector's dependency is its nearest ancestor-or-self with at least this many nodes. */
export const DEP_MIN_NODES = 8;
/** Matches examined / dependencies kept per selector. */
const DEP_MAX_MATCHES = 24;
const DEP_MAX_PER_SELECTOR = 8;
/** Subtrees under this many nodes are too generic to count toward similarity. */
const SKETCH_MIN_NODES = 3;
export const SKETCH_SIZE = 128;

// ---------------------------------------------------------------------------
// Hashing (cyrb53: fast, non-cryptographic; collisions only matter statistically).

function h53(str: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

const b36 = (n: number): string => n.toString(36);

// ---------------------------------------------------------------------------
// Token normalisation.

const IGNORED_TAGS = new Set(["head", "script", "style", "noscript", "template", "br", "wbr", "link", "meta", "title", "base"]);
// Their children join the parent: inline formatting varies with the text.
const TRANSPARENT_TAGS = new Set(["b", "i", "em", "strong", "u", "s", "small", "sub", "sup", "mark", "abbr", "cite", "q", "del", "ins", "bdi", "bdo"]);
const LEAF_TAGS = new Set(["svg", "math", "canvas", "video", "audio", "picture"]);
const STATE_CLASSES = new Set([
  "active", "selected", "current", "open", "opened", "show", "shown", "hidden", "visible", "expanded", "collapsed",
  "collapse", "loading", "loaded", "disabled", "checked", "focus", "focused", "hover", "odd", "even", "first", "last",
  "lazyload", "lazyloaded", "lazyloading", "fade", "in", "on", "off", "js", "no-js", "is-active", "is-open",
  "is-visible", "is-hidden", "is-selected", "sticky", "stuck", "scrolled", "dark", "light",
]);

function normalizePart(p: string): string {
  if (p === "") return p;
  if (/^\d+$/.test(p)) return "#";
  if (/^[0-9a-f]{6,}$/i.test(p)) return "~";
  if (p.length >= 5 && /\d/.test(p) && /[a-z]/i.test(p)) return "~";
  // mixed-case run with no separators and no vowels pattern: css-in-js hashes ("aBcDeF")
  if (p.length >= 5 && /[a-z]/.test(p) && /[A-Z]/.test(p.slice(1)) && !/^[A-Z][a-z]+(?:[A-Z][a-z]+)*$/.test(p) && !/^[a-z]+(?:[A-Z][a-z]+)+$/.test(p)) return "~";
  return p;
}

function normalizeToken(t: string): string {
  return t.split(/([-_])/).map((p) => (p === "-" || p === "_" ? p : normalizePart(p))).join("");
}

function classSig(cls: string | undefined): string {
  if (!cls) return "";
  const out = new Set<string>();
  for (const t of cls.split(/\s+/)) {
    if (!t || STATE_CLASSES.has(t)) continue;
    out.add(normalizeToken(t));
  }
  return [...out].sort().join(".");
}

// ---------------------------------------------------------------------------
// Tree walk.

interface N {
  type: string;
  name?: string;
  attribs?: Record<string, string>;
  children?: N[];
  parent?: N | null;
}

interface Built {
  hash: number;
  size: number;
}

interface NodeInfo extends Built {
  spine: number;
}

interface Analysis {
  rootHash: number;
  nodes: number;
  /** all subtree hashes of nodes with >= SKETCH_MIN_NODES nodes */
  hashes: Set<number>;
  regions: Array<{ path: string; hash: number; size: number; order: number }>;
  /** `${hash}|${spine}` of nodes with >= DEP_MIN_NODES (only when keyed) */
  depKeys?: Set<string>;
  info?: Map<N, NodeInfo>;
  $: cheerio.CheerioAPI;
}

function sigOf(el: N): string {
  const a = el.attribs ?? {};
  let s = el.name ?? "";
  if (a.id) s += "#" + normalizeToken(a.id);
  const c = classSig(a.class);
  if (c) s += "." + c;
  if (a.role) s += "@" + a.role;
  if ((el.name === "input" || el.name === "button") && a.type) s += ":" + a.type;
  let data = "";
  for (const k in a) if (k.startsWith("data-")) data += (data ? "," : "") + normalizeToken(k.slice(5));
  if (data) s += "[" + data.split(",").sort().join(",") + "]";
  return s;
}

// htmlparser2 tree: ~6x faster than parse5 and all this module needs.
const HTMLPARSER2: object = { _useHtmlParser2: true };

function analyze(html: string, mode: { keyed: boolean; info: boolean }): Analysis {
  const $ = cheerio.load(html, HTMLPARSER2 as cheerio.CheerioOptions);
  const root = $.root()[0] as unknown as N;
  const hashes = new Set<number>();
  const regions: Analysis["regions"] = [];
  const depKeys = mode.keyed ? new Set<string>() : undefined;
  const info = mode.info ? new Map<N, NodeInfo>() : undefined;
  let order = 0;
  const MAX_DEPTH = 400;

  // Returns the structural children of `el` (transparent tags flattened).
  function walkChildren(el: N, depth: number, spine: number, path: string): Built[] {
    const out: Built[] = [];
    const seen: Record<string, number> = {};
    for (const ch of el.children ?? []) {
      if (ch.type !== "tag" || !ch.name) continue;
      const name = ch.name;
      if (IGNORED_TAGS.has(name)) continue;
      if (TRANSPARENT_TAGS.has(name)) {
        out.push(...walkChildren(ch, depth, spine, path));
        continue;
      }
      const idx = (seen[name] = (seen[name] ?? -1) + 1);
      out.push(build(ch, depth, spine, path, idx));
    }
    return out;
  }

  function build(el: N, depth: number, spine: number, parentPath: string, idx: number): Built {
    const myOrder = order++;
    const sig = sigOf(el);
    const myPath =
      depth <= REGION_MAX_DEPTH
        ? (parentPath ? parentPath + ">" : "") + (el.name ?? "") + (el.attribs?.id ? "#" + normalizeToken(el.attribs.id) : "") + (idx > 0 ? ":" + idx : "")
        : "";
    let kids: Built[] = [];
    if (!LEAF_TAGS.has(el.name ?? "") && depth < MAX_DEPTH) {
      kids = walkChildren(el, depth + 1, h53(spine + ">" + sig), myPath);
    }
    let size = 1;
    let key = sig + "(";
    let prev = -1;
    for (const k of kids) {
      if (k.hash === prev) continue; // collapse a run of identical siblings
      prev = k.hash;
      size += k.size;
      key += b36(k.hash) + ",";
    }
    const hash = h53(key);
    if (size >= SKETCH_MIN_NODES) hashes.add(hash);
    if (size >= REGION_MIN_NODES && depth <= REGION_MAX_DEPTH) regions.push({ path: myPath, hash, size, order: myOrder });
    if (depKeys && size >= DEP_MIN_NODES) depKeys.add(b36(hash) + "|" + b36(spine));
    if (info) info.set(el, { hash, size, spine });
    return { hash, size };
  }

  // Structure starts at body when present, else at the document's top-level tags.
  let top: N[] = [];
  const find = (n: N, tag: string): N | undefined => {
    for (const c of n.children ?? []) {
      if (c.type === "tag" && c.name === tag) return c;
    }
    return undefined;
  };
  const htmlEl = find(root, "html");
  const body = htmlEl ? find(htmlEl, "body") : find(root, "body");
  if (body) top = [body];
  else if (htmlEl) top = [htmlEl];
  let rootBuilt: Built[];
  if (top.length) {
    rootBuilt = top.map((t) => build(t, 0, 0, "", 0));
  } else {
    // fragment: treat the document's top-level tags as children of a synthetic root
    rootBuilt = walkChildren(root, 0, 0, "");
  }
  let nodes = 0;
  let rootKey = "";
  for (const b of rootBuilt) {
    nodes += b.size;
    rootKey += b36(b.hash) + ",";
  }
  return { rootHash: nodes === 0 ? 0 : h53(rootKey), nodes, hashes, regions, ...(depKeys ? { depKeys } : {}), ...(info ? { info } : {}), $ };
}

function sketchOf(hashes: Iterable<number>): number[] {
  const vals: number[] = [];
  const seen = new Set<number>();
  for (const h of hashes) {
    const v = h % 4294967296;
    if (!seen.has(v)) {
      seen.add(v);
      vals.push(v);
    }
  }
  vals.sort((a, b) => a - b);
  return vals.slice(0, SKETCH_SIZE);
}

function pickRegions(rs: Analysis["regions"]): Array<[string, string, number]> {
  const chosen = rs.length > MAX_REGIONS ? [...rs].sort((a, b) => b.size - a.size || a.order - b.order).slice(0, MAX_REGIONS) : rs;
  return [...chosen].sort((a, b) => a.order - b.order).map((r) => [r.path, b36(r.hash), r.size]);
}

function toFingerprint(a: Analysis): StructureFingerprint {
  return {
    v: 1,
    root: b36(a.rootHash),
    nodes: a.nodes,
    regions: pickRegions(a.regions),
    sketch: sketchOf(a.hashes).map(b36).join(","),
  };
}

/** Selector -> dependency regions, resolved against the same tree the hashes came from. */
function resolveDeps(a: Analysis, selectors: string[]): Record<string, Array<[string, string]>> {
  const out: Record<string, Array<[string, string]>> = {};
  const $ = a.$;
  if (!a.info) return out;
  for (const sel of selectors) {
    let els: N[];
    try {
      els = $(sel).slice(0, DEP_MAX_MATCHES).get() as unknown as N[];
    } catch {
      continue;
    }
    const seen = new Set<string>();
    const deps: Array<[string, string]> = [];
    for (const el of els) {
      let cur: N | null | undefined = el;
      while (cur) {
        const inf = a.info.get(cur);
        if (inf && inf.size >= DEP_MIN_NODES) {
          const k = b36(inf.hash) + "|" + b36(inf.spine);
          if (!seen.has(k)) {
            seen.add(k);
            deps.push([b36(inf.hash), b36(inf.spine)]);
          }
          break;
        }
        cur = cur.parent;
      }
      if (deps.length >= DEP_MAX_PER_SELECTOR) break;
    }
    if (deps.length) out[sel] = deps;
  }
  return out;
}

export interface FingerprintOptions {
  /** CSS selectors of the tool being fingerprinted; their regions are recorded as dependencies. */
  selectors?: string[];
}

/** Structural skeleton + per-region hashes of a page. Deterministic; ~2 ms for a 350 KB page. */
export function structureFingerprint(html: string, opts: FingerprintOptions = {}): StructureFingerprint {
  const selectors = (opts.selectors ?? []).filter((s) => s.trim() !== "");
  const a = analyze(html, { keyed: false, info: selectors.length > 0 });
  const fp = toFingerprint(a);
  if (selectors.length === 0) return fp;
  const deps = resolveDeps(a, selectors);
  return Object.keys(deps).length ? { ...fp, deps } : fp;
}

// ---------------------------------------------------------------------------
// Comparison.

function parseSketch(s: string): number[] {
  return s === "" ? [] : s.split(",").map((x) => parseInt(x, 36));
}

/** Bottom-k Jaccard estimate, reported as Dice. Exact when both sets fit in the sketch. */
function sketchSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  const sa = new Set(a);
  const sb = new Set(b);
  const union = [...new Set([...a, ...b])].sort((x, y) => x - y).slice(0, SKETCH_SIZE);
  let both = 0;
  for (const v of union) if (sa.has(v) && sb.has(v)) both++;
  const j = both / union.length;
  return (2 * j) / (1 + j); // Dice: less harsh than Jaccard when one change dirties every ancestor
}

function compare(
  a: StructureFingerprint,
  b: { root: string; sketch: number[]; regions: Array<[string, string, number]>; hashes?: Set<string> },
): StructureDiff {
  const bHashes = b.hashes ?? new Set(b.regions.map((r) => r[1]).concat(b.root));
  const aHashes = new Set(a.regions.map((r) => r[1]).concat(a.root));
  const similarity = a.root === b.root ? 1 : sketchSimilarity(parseSketch(a.sketch), b.sketch);
  return {
    similarity,
    changedRegions: a.regions.filter((r) => !bHashes.has(r[1])).map((r) => r[0]),
    addedRegions: b.regions.filter((r) => !aHashes.has(r[1])).map((r) => r[0]),
  };
}

/** Overall similarity (0..1) of two fingerprints and which named regions changed. */
export function structureDiff(a: StructureFingerprint, b: StructureFingerprint): StructureDiff {
  return compare(a, { root: b.root, sketch: parseSketch(b.sketch), regions: b.regions });
}

/**
 * Should a stored tool be reused as-is, healed, or regenerated for this page?
 *
 *  - "reuse": structure identical; OR every region the tool's selectors depend
 *    on (their container subtree AND ancestor chain) is unchanged even though
 *    other parts of the page changed or moved; OR (no tool regions known, e.g.
 *    an old record) whole-page similarity >= REUSE_MIN_SIMILARITY.
 *  - "heal": a tool region changed (or similarity is moderate) but the page is
 *    still similar (>= HEAL_MIN_SIMILARITY): run the tool with the heal cascade.
 *  - "regenerate": the page is too different; the stored tool is not worth running.
 *
 * `toolSelectors` are the tool's CSS selectors; dependencies recorded for them
 * when the fingerprint was taken are checked against `currentHtml`.
 */
export function reuseDecision(stored: StructureFingerprint, currentHtml: string, toolSelectors: string[] = []): ReuseResult {
  const wantDeps = !!stored.deps && toolSelectors.some((s) => stored.deps![s]);
  const cur = analyze(currentHtml, { keyed: wantDeps, info: false });
  const fp = toFingerprint(cur);
  const curHashes = new Set<string>([...cur.hashes].map(b36));
  curHashes.add(fp.root);
  const diff = compare(stored, { root: fp.root, sketch: parseSketch(fp.sketch), regions: fp.regions, hashes: curHashes });
  if (stored.root === fp.root) return { ...diff, decision: "reuse", reason: "identical" };

  if (wantDeps && cur.depKeys) {
    const deps = toolSelectors.flatMap((s) => stored.deps![s] ?? []);
    const unchanged = deps.filter(([h, sp]) => cur.depKeys!.has(h + "|" + sp)).length;
    const base = { ...diff, depsChecked: deps.length, depsUnchanged: unchanged };
    if (unchanged === deps.length) return { ...base, decision: "reuse", reason: "tool_regions_unchanged" };
    return {
      ...base,
      decision: diff.similarity >= HEAL_MIN_SIMILARITY ? "heal" : "regenerate",
      reason: "tool_regions_changed",
    };
  }
  if (diff.similarity >= REUSE_MIN_SIMILARITY) return { ...diff, decision: "reuse", reason: "similar" };
  if (diff.similarity >= HEAL_MIN_SIMILARITY) return { ...diff, decision: "heal", reason: "moderate_change" };
  return { ...diff, decision: "regenerate", reason: "large_change" };
}

// ---------------------------------------------------------------------------
// Tool integration helpers.

/** HYPERCRAWL_STRUCTURE_REUSE: on by default; 0 restores the behaviour before structure checks. */
export function structureReuseEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.HYPERCRAWL_STRUCTURE_REUSE?.trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "no" || raw === "off");
}

/** Primary CSS selector of every field of a selector tool ([] for api / hydration tools). */
export function toolSelectors(tool: ToolDef): string[] {
  const meta = tool._ghost_meta;
  if (!("selectors" in meta)) return [];
  return Object.values(meta.selectors).map((set) => set.primary.selector);
}

/** The tool with a structure fingerprint of `html` (the page it was generated / refreshed on). */
export function stampStructure(tool: ToolDef, html: string): ToolDef {
  const meta = tool._ghost_meta;
  if (!("selectors" in meta)) return tool;
  const structure = structureFingerprint(html, { selectors: toolSelectors(tool) });
  return { ...tool, _ghost_meta: { ...meta, structure } };
}
