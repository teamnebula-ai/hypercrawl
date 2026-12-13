/**
 * The real-page corpus: a committed manifest (URL, category, capture date, content
 * hash, gold labels and how each label was derived) plus gitignored raw snapshots.
 *
 * BLIND SET: these labels are never used to tune detection or extraction. They are
 * written once from the captured page and only ever measured against.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { BENCH_DIR } from "../lib/util.js";

export const CATEGORIES = ["product", "article", "docs", "listing", "job", "spa", "challenge"] as const;
export type Category = (typeof CATEGORIES)[number];

/** Descriptive UA naming the project; the robots token is its first product token. */
export const CAPTURE_UA_TOKEN = "HyperCrawlBench";
export const CAPTURE_UA = `${CAPTURE_UA_TOKEN}/1.0 (HyperCrawl open-source benchmark corpus capture; honours robots.txt; at most 1 request/second per host)`;

export function corpusDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.BENCH_CORPUS_DIR ? path.resolve(env.BENCH_CORPUS_DIR) : path.join(BENCH_DIR, "corpus");
}
export function manifestPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(corpusDir(env), "manifest.json");
}
export function rawDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(corpusDir(env), "raw");
}

export interface DataIntentGold {
  /** Text the caller asks for; it is visible on the captured page. */
  needle: string;
  /** Should the cheap data rung (structured / embedded data) count as success for this needle? */
  expectSuccess: boolean;
  derivation: string;
}

export interface ExtractionGold {
  /** field name -> expected value (whitespace-normalised, compared case-sensitively). */
  fields: Record<string, string>;
  derivation: string;
}

export interface GoldLabels {
  blocked: boolean;
  /** Short label for the kind of block (cloudflare-challenge, datadome, http-403, login-wall, ...). */
  blockKind?: string;
  blockedDerivation: string;
  /** Gold for the real-browser render, when one was captured. */
  renderedBlocked?: boolean;
  dataIntent?: DataIntentGold;
  extraction?: ExtractionGold;
  /** contentHash of the snapshot the labels were written against. */
  labelledHash: string;
}

export interface CorpusEntry {
  id: string;
  url: string;
  category: Category;
  capturedAt: string;
  /** HTTP status of the plain fetch. */
  status: number;
  /** Final URL after redirects (scrubbed). */
  finalUrl: string;
  /** sha256 of the stored (scrubbed) HTML. */
  contentHash: string;
  bytes: number;
  /** A real-browser render was captured as well. */
  rendered?: { status?: number; contentHash: string; bytes: number };
  gold?: GoldLabels;
}

export interface SkippedUrl {
  url: string;
  category: Category;
  reason: string;
  at: string;
}

export interface CorpusManifest {
  schema: 1;
  blind: true;
  note: string;
  userAgent: string;
  entries: CorpusEntry[];
  skipped: SkippedUrl[];
}

export interface RawSnapshot {
  id: string;
  url: string;
  finalUrl: string;
  status: number;
  capturedAt: string;
  headers: Record<string, string>;
  html: string;
  rendered?: { finalUrl: string; status?: number; html: string };
}

export const BLIND_NOTE =
  "BLIND SET. Labels were written once from the captured page and are never used to tune block detection, " +
  "data-intent or extraction code. Raw snapshots live in bench/corpus/raw/ (gitignored, never committed or published); " +
  "only this manifest (URL, category, capture date, content hash, gold labels and their derivation) is committed.";

export function emptyManifest(): CorpusManifest {
  return { schema: 1, blind: true, note: BLIND_NOTE, userAgent: CAPTURE_UA, entries: [], skipped: [] };
}

export function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

export function entryId(url: string, category: string): string {
  let host = "x";
  try {
    host = new URL(url).hostname.replace(/^www\./, "").replace(/[^a-z0-9]+/gi, "-").slice(0, 32);
  } catch { /* keep "x" */ }
  return `${category}-${host}-${sha256(url).slice(0, 8)}`;
}

export function loadManifest(env: NodeJS.ProcessEnv = process.env): CorpusManifest | null {
  const p = manifestPath(env);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, "utf8")) as CorpusManifest;
}

export function saveManifest(m: CorpusManifest, env: NodeJS.ProcessEnv = process.env): void {
  const p = manifestPath(env);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const sorted: CorpusManifest = {
    ...m,
    entries: [...m.entries].sort((a, b) => a.category.localeCompare(b.category) || a.url.localeCompare(b.url)),
    skipped: [...m.skipped].sort((a, b) => a.category.localeCompare(b.category) || a.url.localeCompare(b.url)),
  };
  fs.writeFileSync(p, JSON.stringify(sorted, null, 2) + "\n");
}

export function rawPath(id: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(rawDir(env), `${id}.json`);
}

export function loadRaw(id: string, env: NodeJS.ProcessEnv = process.env): RawSnapshot | null {
  const p = rawPath(id, env);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, "utf8")) as RawSnapshot;
}

const EMAIL_IN_MANIFEST = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/;

/**
 * Structural validation of a manifest. Returns human-readable problems (empty = valid).
 * Also refuses anything that looks like page content or PII leaking into the
 * committed file (an `html` field, e-mail addresses, overlong gold values).
 */
export function validateManifest(m: unknown): string[] {
  const errs: string[] = [];
  if (!m || typeof m !== "object") return ["manifest is not an object"];
  const man = m as Partial<CorpusManifest>;
  if (man.schema !== 1) errs.push("schema must be 1");
  if (man.blind !== true) errs.push("blind must be true");
  if (!Array.isArray(man.entries)) return [...errs, "entries must be an array"];
  if (!Array.isArray(man.skipped)) errs.push("skipped must be an array");
  const ids = new Set<string>();
  const urls = new Set<string>();
  for (const [i, e] of man.entries.entries()) {
    const at = `entries[${i}] (${(e as CorpusEntry)?.id ?? "?"})`;
    if (!e || typeof e !== "object") { errs.push(`${at}: not an object`); continue; }
    if ("html" in e) errs.push(`${at}: page content must not be stored in the manifest`);
    if (typeof e.id !== "string" || !/^[\w-]+$/.test(e.id)) errs.push(`${at}: bad id`);
    if (ids.has(e.id)) errs.push(`${at}: duplicate id`);
    ids.add(e.id);
    if (urls.has(e.url)) errs.push(`${at}: duplicate url`);
    urls.add(e.url);
    try { new URL(e.url); } catch { errs.push(`${at}: bad url`); }
    if (!(CATEGORIES as readonly string[]).includes(e.category)) errs.push(`${at}: unknown category ${e.category}`);
    if (!/^[0-9a-f]{64}$/.test(e.contentHash ?? "")) errs.push(`${at}: contentHash must be sha256 hex`);
    if (typeof e.status !== "number") errs.push(`${at}: status must be a number`);
    if (Number.isNaN(Date.parse(e.capturedAt))) errs.push(`${at}: capturedAt must be a date`);
    const g = e.gold;
    if (!g) continue;
    if (typeof g.blocked !== "boolean") errs.push(`${at}: gold.blocked must be boolean`);
    if (!g.blockedDerivation) errs.push(`${at}: gold.blockedDerivation is required`);
    if (!/^[0-9a-f]{64}$/.test(g.labelledHash ?? "")) errs.push(`${at}: gold.labelledHash must be sha256 hex`);
    const strings: string[] = [];
    if (g.dataIntent) {
      if (typeof g.dataIntent.needle !== "string" || !g.dataIntent.needle) errs.push(`${at}: dataIntent.needle required`);
      if (typeof g.dataIntent.expectSuccess !== "boolean") errs.push(`${at}: dataIntent.expectSuccess must be boolean`);
      if (!g.dataIntent.derivation) errs.push(`${at}: dataIntent.derivation required`);
      if (g.blocked && g.dataIntent.expectSuccess) errs.push(`${at}: a blocked page cannot expect data success`);
      strings.push(g.dataIntent.needle);
    }
    if (g.extraction) {
      const fields = Object.entries(g.extraction.fields ?? {});
      if (fields.length < 1 || fields.length > 4) errs.push(`${at}: extraction needs 1-4 fields`);
      if (!g.extraction.derivation) errs.push(`${at}: extraction.derivation required`);
      for (const [k, v] of fields) {
        if (typeof v !== "string" || !v.trim()) errs.push(`${at}: extraction.${k} must be a non-empty string`);
        else strings.push(v);
      }
    }
    for (const s of strings) {
      if (s.length > 200) errs.push(`${at}: gold value longer than 200 chars (labels are short facts, not page content)`);
      if (EMAIL_IN_MANIFEST.test(s)) errs.push(`${at}: gold value contains an e-mail address`);
    }
  }
  return errs;
}
