/**
 * @hypercrawl/core — read-scripts.ts
 *
 * Read scripts (Phase 7, P7.2): the per-site recipe cache, the Ghost loop for
 * reads. The first winning acquire on (host, path template) whose data sits in
 * the page's own HTML (hydration / JSON-LD) teaches a RECIPE: which embedded
 * records carried it (source + JSON-LD types), a JSON pointer to the needle
 * inside them, the records' key shape, the record-identity relations that held,
 * and the page's F4 structure fingerprint. Later visits to the same template run
 * the recipe first, on ONE plain GET (no browser):
 *
 *   - `recipeStructureDecision`: reuse / heal / regenerate (dom-structure.ts),
 *     where intact learned records turn a skeleton `regenerate` into `heal`.
 *     regenerate = skip the recipe; it counts as a miss, and the recipe is
 *     relearned from the ladder's win once it is demoted (RECIPE_MISS_LIMIT).
 *   - `applyReadRecipe`: the SAME relevance rules the ladder's hydration rung
 *     uses (selectRelevantRecords, the needle), restricted to the learned record
 *     kinds, then the recipe's own guards: the key shape still matches, the
 *     pointer still resolves, and every record still belongs to THIS page
 *     (checkIdentity). Any failure returns no data, so a recipe never answers
 *     with less verification than the ladder.
 *
 * Pure: no IO. The data front door (mcp-server acquire-tool.ts) stores recipes
 * in capability memory (artifact kind `recipe`, tier 0) and wires the plain GET.
 */
import { containsNeedle, isEmptyData, normalizeForMatch } from "./acquire.js";
import { extractEmbeddedData, type EmbeddedDataRecord } from "./hydration.js";
import {
  checkIdentity,
  learnIdentity,
  parseIdentityRelations,
  selectRelevantRecords,
  type IdentityRelation,
} from "./waterfall.js";
import { reuseDecision, structureFingerprint, type ReuseResult, type StructureFingerprint } from "./dom-structure.js";

/** The route a recipe replays. v0 has one: one plain GET + the embedded records. */
export type ReadRecipeRoute = "fetch-hydration";

export interface ReadRecipeSource {
  /** Embedded record source (`json-ld`, `__NEXT_DATA__`, `window.__appData`, ...). */
  source: string;
  /** JSON-LD only: the lower-cased `@type`s of the nodes that carried the data. */
  ldTypes?: string[];
}

export interface ReadRecipe {
  v: 1;
  route: ReadRecipeRoute;
  /** Which embedded records answer (in the order the win returned them). */
  sources: ReadRecipeSource[];
  /** Where the needle sat in the learned records (JSON pointer inside one record's data). */
  pointer?: { source: string; path: string };
  /** `source:key.path` key paths of the learned records (depth <= 4); a reuse must keep most of them. */
  shape: string[];
  /** Record-identity relations per record source that held when learned. */
  identity: Array<{ source: string; relations: IdentityRelation[] }>;
  /** F4 structure fingerprint of the page the recipe was learned on. */
  structure: StructureFingerprint;
  /** Selectors whose regions the fingerprint records (identity anchors on the page). */
  depSelectors: string[];
  /** Learned from a win whose needle was found in the records. */
  learnedWithNeedle: boolean;
}

/** HYPERCRAWL_READ_SCRIPTS: on unless 0/false/no/off. */
export function readScriptsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = env.HYPERCRAWL_READ_SCRIPTS?.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "no" || v === "off");
}

/** Jaccard overlap a reused record set's key shape must keep with the learned one. */
export const RECIPE_SHAPE_MIN = 0.5;
/** Page regions the structure fingerprint tracks for a hydration recipe. */
const DEP_SELECTORS = ["h1"];

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** The records of a winning payload: `[{source, data}]` (normalizeWaterfall's shape). */
function asRecords(data: unknown): EmbeddedDataRecord[] | null {
  if (!Array.isArray(data) || data.length === 0) return null;
  const out: EmbeddedDataRecord[] = [];
  for (const r of data) {
    if (!isRecord(r) || typeof r.source !== "string" || !("data" in r)) return null;
    out.push({ source: r.source, data: r.data });
  }
  return out;
}

function ldTypesOf(data: unknown): string[] {
  const nodes = Array.isArray(data) ? data : [data];
  const out = new Set<string>();
  for (const n of nodes) {
    if (!isRecord(n)) continue;
    const t = n["@type"];
    for (const x of Array.isArray(t) ? t : [t]) if (typeof x === "string") out.add(x.toLowerCase());
  }
  return [...out];
}

function sourcesOf(records: EmbeddedDataRecord[]): ReadRecipeSource[] {
  const out: ReadRecipeSource[] = [];
  for (const r of records) {
    const types = r.source === "json-ld" ? ldTypesOf(r.data) : [];
    const prev = out.find((s) => s.source === r.source);
    if (prev) {
      if (prev.ldTypes) prev.ldTypes = [...new Set([...prev.ldTypes, ...types])];
      continue;
    }
    out.push(r.source === "json-ld" ? { source: r.source, ldTypes: types } : { source: r.source });
  }
  return out;
}

/** Key paths of one value (objects by key, arrays through their first element), depth <= 4. */
function keyPaths(v: unknown, prefix: string, depth: number, out: Set<string>): void {
  if (depth > 4 || v === null || typeof v !== "object") return;
  if (Array.isArray(v)) {
    if (v.length > 0) keyPaths(v[0], `${prefix}[].`, depth + 1, out);
    return;
  }
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    out.add(prefix + k);
    keyPaths(x, `${prefix}${k}.`, depth + 1, out);
  }
}

/** `source:key.path` key paths of a record set. */
export function recordShape(records: EmbeddedDataRecord[]): string[] {
  const out = new Set<string>();
  for (const r of records) keyPaths(r.data, `${r.source}:`, 0, out);
  return [...out];
}

function shapeHolds(learned: string[], records: EmbeddedDataRecord[]): boolean {
  if (learned.length === 0) return true;
  const got = new Set(recordShape(records));
  if (got.size === 0) return false;
  let inter = 0;
  for (const k of learned) if (got.has(k)) inter++;
  return inter / (learned.length + got.size - inter) >= RECIPE_SHAPE_MIN;
}

function escapePointer(k: string): string {
  return k.replace(/~/g, "~0").replace(/\//g, "~1");
}

/** JSON pointer of the first scalar leaf carrying the needle (exact match preferred). */
function needlePointer(v: unknown, needle: string): string | null {
  const n = normalizeForMatch(needle);
  if (n === "") return null;
  let contains: string | null = null;
  const walk = (x: unknown, path: string, depth: number): string | null => {
    if (depth > 24 || x === null || x === undefined) return null;
    if (typeof x === "string" || typeof x === "number") {
      const s = normalizeForMatch(String(x));
      if (s === n) return path;
      if (contains === null && s.includes(n)) contains = path;
      return null;
    }
    if (typeof x !== "object") return null;
    const entries: Array<[string, unknown]> = Array.isArray(x) ? x.map((y, i) => [String(i), y]) : Object.entries(x as Record<string, unknown>);
    for (const [k, y] of entries) {
      const hit = walk(y, `${path}/${escapePointer(k)}`, depth + 1);
      if (hit !== null) return hit;
    }
    return null;
  };
  return walk(v, "", 0) ?? contains;
}

function resolvePointer(v: unknown, path: string): unknown {
  if (path === "") return v;
  let cur: unknown = v;
  for (const raw of path.split("/").slice(1)) {
    const k = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(cur)) cur = cur[Number(k)];
    else if (isRecord(cur)) cur = cur[k];
    else return undefined;
  }
  return cur;
}

export interface LearnRecipeInput {
  url: string;
  /** The PLAIN (un-rendered) HTML of the page the records were verified on. */
  html: string;
  /** The winning via; only `hydration` teaches a recipe. */
  via: string;
  /** Which path served `html`; only a plain fetch (`fetch`) teaches a recipe. */
  served?: "fetch" | "render";
  /** The winning records (`[{source, data}]`). */
  data: unknown;
  needle: string;
  /** The page's resolved capability template (URL identity for sibling-evidence slugs). */
  template?: string;
}

/**
 * Learn a recipe from a fetch-served hydration win, or null when the win cannot
 * teach one (render-served, text-verified, the markdown floor, no records). With
 * no needle, a recipe is learned only when record identity ties the records to
 * the page (otherwise nothing could tell a sibling's record from a wrong one).
 */
export function learnReadRecipe(input: LearnRecipeInput): ReadRecipe | null {
  if (input.via !== "hydration" || input.served !== "fetch") return null;
  const records = asRecords(input.data);
  if (!records || isEmptyData(records.map((r) => r.data))) return null;
  const needle = input.needle;
  const withNeedle = needle !== "" && containsNeedle(records.map((r) => r.data), needle);
  if (needle !== "" && !withNeedle) return null;
  const identity: ReadRecipe["identity"] = [];
  for (const r of records) {
    if (identity.some((x) => x.source === r.source)) continue;
    const relations = learnIdentity(input.url, input.html, r.data, input.template ? { template: input.template } : {});
    if (relations.length > 0) identity.push({ source: r.source, relations });
  }
  if (!withNeedle && identity.length === 0) return null;
  let pointer: ReadRecipe["pointer"];
  if (withNeedle) {
    for (const r of records) {
      const p = needlePointer(r.data, needle);
      if (p !== null) {
        pointer = { source: r.source, path: p };
        break;
      }
    }
  }
  let structure: StructureFingerprint;
  try {
    structure = structureFingerprint(input.html, { selectors: DEP_SELECTORS });
  } catch {
    return null;
  }
  return {
    v: 1,
    route: "fetch-hydration",
    sources: sourcesOf(records),
    ...(pointer ? { pointer } : {}),
    shape: recordShape(records),
    identity,
    structure,
    depSelectors: [...DEP_SELECTORS],
    learnedWithNeedle: withNeedle,
  };
}

/**
 * Does `b` read the record kinds `a` reads: each of `a`'s record sources and, for
 * JSON-LD, overlapping node types (`b` may carry more)? A ladder win of the same kinds after a recipe
 * miss is the template's records drifting (relearn now); another kind is another
 * page kind under the template (a category page under a product template).
 */
export function sameRecordKinds(a: Pick<ReadRecipe, "sources">, b: Pick<ReadRecipe, "sources">): boolean {
  // Every kind `a` reads must be in `b` (`b` may carry more: a needle-less win returns more records).
  for (const x of a.sources) {
    const y = b.sources.find((s) => s.source === x.source);
    if (!y) return false;
    const xt = x.ldTypes ?? [];
    const yt = y.ldTypes ?? [];
    if ((xt.length > 0 || yt.length > 0) && !xt.some((t) => yt.includes(t))) return false;
  }
  return true;
}

/** Parse a stored recipe defensively (it round-trips through JSON / a DB). */
export function parseReadRecipe(v: unknown): ReadRecipe | null {
  if (!isRecord(v) || v.v !== 1 || v.route !== "fetch-hydration") return null;
  if (!Array.isArray(v.sources) || !Array.isArray(v.shape) || !Array.isArray(v.identity)) return null;
  const s = v.structure;
  if (!isRecord(s) || typeof s.root !== "string" || typeof s.sketch !== "string" || !Array.isArray(s.regions)) return null;
  const sources: ReadRecipeSource[] = [];
  for (const x of v.sources) {
    if (!isRecord(x) || typeof x.source !== "string") return null;
    sources.push(Array.isArray(x.ldTypes) ? { source: x.source, ldTypes: x.ldTypes.filter((t): t is string => typeof t === "string") } : { source: x.source });
  }
  if (sources.length === 0) return null;
  const identity: ReadRecipe["identity"] = [];
  for (const x of v.identity) {
    if (!isRecord(x) || typeof x.source !== "string") continue;
    const relations = parseIdentityRelations(x.relations);
    if (relations.length > 0) identity.push({ source: x.source, relations });
  }
  const p = v.pointer;
  const pointer = isRecord(p) && typeof p.source === "string" && typeof p.path === "string" ? { source: p.source, path: p.path } : undefined;
  return {
    v: 1,
    route: "fetch-hydration",
    sources,
    ...(pointer ? { pointer } : {}),
    shape: v.shape.filter((k): k is string => typeof k === "string"),
    identity,
    structure: s as unknown as StructureFingerprint,
    depSelectors: Array.isArray(v.depSelectors) ? v.depSelectors.filter((k): k is string => typeof k === "string") : [...DEP_SELECTORS],
    learnedWithNeedle: v.learnedWithNeedle === true,
  };
}

/**
 * The F4 decision for running `recipe` on `html`: reuse / heal / regenerate.
 *
 * A recipe reads embedded records, not the DOM, so its dependency region is the
 * record set: the page skeleton decides reuse / heal by similarity alone (the h1
 * region is identity evidence, checked on apply, not a structural dependency),
 * and a skeleton change the F4 rule calls `regenerate` is downgraded to `heal`
 * (reason `records_intact`) while the learned record kinds are still on the page
 * in the learned shape. Heal still applies every verification guard, so this only
 * widens where the recipe is TRIED, never what it may answer.
 */
export type RecipeStructureResult = Omit<ReuseResult, "reason"> & { reason: ReuseResult["reason"] | "records_intact" };

export function recipeStructureDecision(recipe: ReadRecipe, html: string): RecipeStructureResult {
  const dom = reuseDecision(recipe.structure, html);
  if (dom.decision !== "regenerate") return dom;
  return recordsIntact(recipe, html) ? { ...dom, decision: "heal", reason: "records_intact" } : dom;
}

/** Are the recipe's record kinds on the page, in (most of) the learned shape? */
function recordsIntact(recipe: ReadRecipe, html: string): boolean {
  let embedded: EmbeddedDataRecord[];
  try {
    embedded = extractEmbeddedData(html);
  } catch {
    return false;
  }
  const want = new Map(recipe.sources.map((s) => [s.source, s.ldTypes]));
  const records = embedded
    .filter((r) => want.has(r.source))
    .map((r) => narrowLd(r, want.get(r.source)))
    .filter((r): r is EmbeddedDataRecord => r !== null);
  if (records.length === 0) return false;
  if (!recipe.sources.every((s) => records.some((r) => r.source === s.source))) return false;
  return shapeHolds(recipe.shape, records);
}

export type ApplyRecipeResult =
  | { ok: true; data: EmbeddedDataRecord[] }
  | { ok: false; reason: "recipe_records_missing" | "recipe_needle_missing" | "recipe_shape_changed" | "recipe_wrong_record" };

/** Keep only JSON-LD nodes of the learned types. */
function narrowLd(rec: EmbeddedDataRecord, types: string[] | undefined): EmbeddedDataRecord | null {
  if (rec.source !== "json-ld" || !types || types.length === 0) return rec;
  const nodes = Array.isArray(rec.data) ? rec.data : [rec.data];
  const kept = nodes.filter((n) => ldTypesOf(n).some((t) => types.includes(t)));
  if (kept.length === 0) return null;
  return { source: rec.source, data: kept.length === 1 ? kept[0] : kept };
}

/**
 * Run a recipe on a page's plain HTML. The learned record kinds go through the
 * ladder's own relevance rules (selectRelevantRecords with the needle), then the
 * recipe's guards: shape, pointer, record identity. Never returns data that
 * failed any check.
 */
export function applyReadRecipe(
  recipe: ReadRecipe,
  url: string,
  html: string,
  needle: string,
  opts: { template?: string } = {},
): ApplyRecipeResult {
  let embedded: EmbeddedDataRecord[];
  try {
    embedded = extractEmbeddedData(html);
  } catch {
    embedded = [];
  }
  const want = new Map(recipe.sources.map((s) => [s.source, s.ldTypes]));
  const candidates = embedded.filter((r) => want.has(r.source));
  const narrow = (rs: EmbeddedDataRecord[]) =>
    rs.map((r) => narrowLd(r, want.get(r.source))).filter((r): r is EmbeddedDataRecord => r !== null);
  let records = narrow(selectRelevantRecords(candidates, needle));
  if (needle !== "" && records.length > 0 && !containsNeedle(records.map((r) => r.data), needle)) records = [];
  if (records.length === 0) {
    if (needle !== "" && narrow(selectRelevantRecords(candidates, "")).length > 0) return { ok: false, reason: "recipe_needle_missing" };
    return { ok: false, reason: "recipe_records_missing" };
  }
  if (!shapeHolds(recipe.shape, records)) return { ok: false, reason: "recipe_shape_changed" };
  if (recipe.pointer) {
    const host = records.find((r) => r.source === recipe.pointer!.source);
    const leaf = host ? resolvePointer(host.data, recipe.pointer.path) : undefined;
    if (leaf === undefined || leaf === null || isEmptyData(leaf) || typeof leaf === "object") {
      return { ok: false, reason: "recipe_shape_changed" };
    }
  }
  for (const id of recipe.identity) {
    for (const r of records.filter((x) => x.source === id.source)) {
      if (checkIdentity(id.relations, url, html, r.data, opts).verdict === "mismatch") return { ok: false, reason: "recipe_wrong_record" };
    }
  }
  return { ok: true, data: records };
}

/**
 * The records the ladder's hydration rung would accept on this HTML, ignoring
 * the fetch-first page classifier (app shell / thin / video): used to learn a
 * recipe after a RENDERED win when the plain HTML already carried the data.
 */
export function plainHydrationRecords(html: string, needle: string): EmbeddedDataRecord[] {
  let embedded: EmbeddedDataRecord[];
  try {
    embedded = extractEmbeddedData(html);
  } catch {
    return [];
  }
  const rel = selectRelevantRecords(embedded, needle);
  if (needle !== "" && !containsNeedle(rel.map((r) => r.data), needle)) return [];
  return rel;
}
