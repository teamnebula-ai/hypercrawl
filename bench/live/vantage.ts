/**
 * Capture vantages. The primary capture (bench/corpus/manifest.json + raw/) is one
 * network location with the honest bench UA. A second vantage re-captures the same
 * URLs with a different UA profile and/or through an outbound proxy, so the live
 * numbers can be checked for "would another client have been served differently?".
 *
 *   bench/corpus/vantages.json                committed: per-vantage entries keyed by vantage name
 *                                             (URL, status, hash; proxy as host:port, never credentials)
 *   bench/corpus/vantages/<name>/raw/<id>.json gitignored scrubbed snapshots
 *
 * Ids are the primary corpus ids (entryId(url, category)), so pages pair up across
 * vantages. A vantage entry may carry a manual block label (`gold`); otherwise its
 * block label comes from the labeller's documented rules applied to the vantage
 * snapshot (bench/live/label.ts, independent of HyperCrawl's detector).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { CAPTURE_UA, CATEGORIES, corpusDir, loadManifest, loadRaw, type Category, type CorpusEntry, type RawSnapshot, type SkippedUrl } from "./corpus.js";
import { propose } from "./label.js";
import { ratio } from "../lib/util.js";

export const PRIMARY_VANTAGE = "primary";
export const UA_PROFILES = ["bench", "browser"] as const;
export type UaProfile = (typeof UA_PROFILES)[number];

/**
 * A desktop Chrome top-level navigation. Used only for the second-vantage capture, which
 * still honours robots.txt for the HyperCrawlBench token and the same per-host rate limit.
 */
export const BROWSER_PROFILE: { userAgent: string; headers: Record<string, string> } = {
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  headers: {
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
    "accept-language": "en-US,en;q=0.9",
    "sec-ch-ua": '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"macOS"',
    "sec-fetch-dest": "document",
    "sec-fetch-mode": "navigate",
    "sec-fetch-site": "none",
    "sec-fetch-user": "?1",
    "upgrade-insecure-requests": "1",
  },
};

export function profileHeaders(p: UaProfile): { userAgent: string; headers: Record<string, string> } {
  return p === "browser" ? { userAgent: BROWSER_PROFILE.userAgent, headers: { ...BROWSER_PROFILE.headers } } : { userAgent: CAPTURE_UA, headers: {} };
}

/** host:port of a proxy URL; credentials are never part of the description. */
export function describeProxy(url: string): string {
  const u = new URL(url);
  return `${u.hostname}:${u.port || (u.protocol === "https:" ? "443" : "80")}`;
}

export const VANTAGE_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/i;

export interface VantageEntry {
  id: string;
  url: string;
  category: Category;
  capturedAt: string;
  status: number;
  finalUrl: string;
  contentHash: string;
  bytes: number;
  rendered?: { status?: number; contentHash: string; bytes: number };
  /** Optional manual block label for this vantage's snapshot. */
  gold?: { blocked: boolean; blockedDerivation: string };
}

export interface VantageInfo {
  name: string;
  uaProfile: UaProfile;
  userAgent: string;
  /** host:port of the outbound proxy, or null for a direct capture. */
  proxy: string | null;
  note?: string;
  entries: VantageEntry[];
  skipped: SkippedUrl[];
}

export interface VantagesManifest {
  schema: 1;
  blind: true;
  note: string;
  vantages: Record<string, VantageInfo>;
}

export function emptyVantages(): VantagesManifest {
  return {
    schema: 1,
    blind: true,
    note: "Second-vantage captures of the blind corpus, keyed by vantage. Snapshots live in bench/corpus/vantages/<name>/raw/ (gitignored); only URL, status, hash and labels are committed. Proxies are recorded as host:port.",
    vantages: {},
  };
}

export function vantagesPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(corpusDir(env), "vantages.json");
}
export function vantageRawDir(name: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!VANTAGE_NAME.test(name)) throw new Error(`bad vantage name: ${name}`);
  return path.join(corpusDir(env), "vantages", name, "raw");
}
export function vantageRawPath(name: string, id: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(vantageRawDir(name, env), `${id}.json`);
}

export function loadVantages(env: NodeJS.ProcessEnv = process.env): VantagesManifest | null {
  const p = vantagesPath(env);
  return fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, "utf8")) as VantagesManifest) : null;
}

export function saveVantages(m: VantagesManifest, env: NodeJS.ProcessEnv = process.env): void {
  const p = vantagesPath(env);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const sorted: VantagesManifest = { ...m, vantages: {} };
  for (const name of Object.keys(m.vantages).sort()) {
    const v = m.vantages[name]!;
    sorted.vantages[name] = {
      ...v,
      entries: [...v.entries].sort((a, b) => a.category.localeCompare(b.category) || a.url.localeCompare(b.url)),
      skipped: [...v.skipped].sort((a, b) => a.category.localeCompare(b.category) || a.url.localeCompare(b.url)),
    };
  }
  fs.writeFileSync(p, JSON.stringify(sorted, null, 2) + "\n");
}

export function loadVantageRaw(name: string, id: string, env: NodeJS.ProcessEnv = process.env): RawSnapshot | null {
  const p = vantageRawPath(name, id, env);
  return fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, "utf8")) as RawSnapshot) : null;
}

export function validateVantages(m: unknown): string[] {
  if (!m || typeof m !== "object") return ["vantages manifest is not an object"];
  const man = m as Partial<VantagesManifest>;
  const errs: string[] = [];
  if (man.schema !== 1) errs.push("schema must be 1");
  if (man.blind !== true) errs.push("blind must be true");
  if (!man.vantages || typeof man.vantages !== "object") return [...errs, "vantages must be an object"];
  for (const [name, v] of Object.entries(man.vantages)) {
    const at = `vantage ${name}`;
    if (!VANTAGE_NAME.test(name) || name === PRIMARY_VANTAGE) errs.push(`${at}: bad vantage name`);
    if (v.name !== name) errs.push(`${at}: name must match its key`);
    if (!(UA_PROFILES as readonly string[]).includes(v.uaProfile)) errs.push(`${at}: unknown uaProfile`);
    if (v.proxy !== null && (typeof v.proxy !== "string" || /[@/]/.test(v.proxy))) errs.push(`${at}: proxy must be host:port without credentials`);
    if (!Array.isArray(v.entries)) { errs.push(`${at}: entries must be an array`); continue; }
    const ids = new Set<string>();
    for (const [i, e] of v.entries.entries()) {
      const eat = `${at} entries[${i}]`;
      if ("html" in (e as object)) errs.push(`${eat}: page content must not be stored in the manifest`);
      if (ids.has(e.id)) errs.push(`${eat}: duplicate id`);
      ids.add(e.id);
      if (!(CATEGORIES as readonly string[]).includes(e.category)) errs.push(`${eat}: unknown category`);
      if (!/^[0-9a-f]{64}$/.test(e.contentHash ?? "")) errs.push(`${eat}: contentHash must be sha256 hex`);
    }
  }
  return errs;
}

// ---------------------------------------------------------------------------
// Scoring

interface Confusion { tp: number; fp: number; fn: number; tn: number }

/**
 * Per-vantage block-detection scores and cross-vantage disagreement against the
 * primary capture:
 *   vantage.<v>.block.*              detector vs the vantage's block label
 *   vantage.<v>.paired               pages labelled in the primary corpus and captured in <v>
 *   vantage.<v>.servedDisagreement   paired pages where the site served a block to one vantage only
 *   vantage.<v>.predDisagreement     paired pages where the detector's verdicts differ
 */
export function scoreVantages(
  env: NodeJS.ProcessEnv,
  detect: (html: string, status?: number) => boolean,
): { metrics: Record<string, number>; cases: Array<Record<string, unknown>> } {
  const vm = loadVantages(env);
  const metrics: Record<string, number> = {};
  const cases: Array<Record<string, unknown>> = [];
  if (!vm || Object.keys(vm.vantages).length === 0) return { metrics, cases };
  const primary = new Map<string, CorpusEntry>((loadManifest(env)?.entries ?? []).filter((e) => e.gold).map((e) => [e.id, e]));
  let scored = 0;
  for (const [name, v] of Object.entries(vm.vantages)) {
    const c: Confusion = { tp: 0, fp: 0, fn: 0, tn: 0 };
    let paired = 0, served = 0, pred = 0, fromRules = 0;
    for (const e of v.entries) {
      const raw = loadVantageRaw(name, e.id, env);
      if (!raw) continue;
      let gold: boolean;
      if (e.gold) gold = e.gold.blocked;
      else { gold = propose(e as CorpusEntry, raw).gold.blocked; fromRules++; }
      const p = detect(raw.html, raw.status);
      if (gold && p) c.tp++; else if (!gold && p) c.fp++; else if (gold) c.fn++; else c.tn++;
      const pe = primary.get(e.id);
      const pr = pe ? loadRaw(pe.id, env) : null;
      const row: Record<string, unknown> = { vantage: name, id: e.id, url: e.url, status: raw.status, goldBlocked: gold, predBlocked: p };
      if (pe && pr) {
        paired++;
        const pp = detect(pr.html, pr.status);
        row.primaryGoldBlocked = pe.gold!.blocked;
        row.primaryPredBlocked = pp;
        if (pe.gold!.blocked !== gold) { served++; row.servedDisagreement = true; }
        if (pp !== p) { pred++; row.predDisagreement = true; }
      }
      cases.push(row);
    }
    const n = c.tp + c.fp + c.fn + c.tn;
    if (n === 0) continue;
    scored++;
    const k = `vantage.${name}.`;
    metrics[`${k}block.n`] = n;
    metrics[`${k}block.blocked`] = c.tp + c.fn;
    metrics[`${k}block.accuracy`] = ratio(c.tp + c.tn, n);
    metrics[`${k}block.precision`] = ratio(c.tp, c.tp + c.fp);
    metrics[`${k}block.recall`] = ratio(c.tp, c.tp + c.fn);
    metrics[`${k}block.fpr`] = ratio(c.fp, c.fp + c.tn);
    metrics[`${k}paired`] = paired;
    metrics[`${k}servedDisagreement`] = served;
    metrics[`${k}servedDisagreementRate`] = ratio(served, paired);
    metrics[`${k}predDisagreement`] = pred;
    metrics[`${k}goldFromRules`] = fromRules;
  }
  if (scored > 0) metrics.vantages = scored;
  return { metrics, cases };
}
