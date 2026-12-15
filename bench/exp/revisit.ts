/**
 * Phase 6 / F3: the repeat-visit benchmark. "Learn a site once, replay cheaply" has never been
 * measured on real pages: the Phase 5 harness starts a fresh MCP server per page. Here the pages of
 * one site (same host + URL pattern) are visited in sequence on ONE persistent server with the
 * registry on (its own Postgres database), and again, as a cold control, each on a fresh server with
 * the learned state wiped. Per visit: path, which learned artifact was reused, latency,
 * browser-seconds, bytes, LLM calls/tokens (always 0: no key is reachable), correctness.
 *
 *   npx tsx bench/exp/revisit.ts plan --gold <gold.json> --out <plan.json> [--max-sites 25] [--min-pages 3] [--max-pages 5] [--target-pages 4] [--no-discover]
 *   npx tsx bench/exp/revisit.ts run  --plan <plan.json> --out <dir> [--db <url>] [--gap-ms 1500] [--no-cold] [--only <substr>] [--timeout-ms 90000]
 *   npx tsx bench/exp/revisit.ts report --out <dir>
 *
 * See docs/prd/10x-phase6.md, "Repeat-visit benchmark".
 */
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs as nodeParseArgs } from "node:util";
import { promisify } from "node:util";
import { pathTemplateOf } from "@hypercrawl/core";
import { armEnv, DEFAULT_TIMEOUT_MS, type McpCall, type McpSession } from "./arms.js";
import { loadGold } from "./live-run.js";
import { openMcpSession } from "./mcp-session.js";
import { discoverSiblings, fetchTextReal } from "./revisit-discover.js";
import { scorePage } from "./score.js";
import type { ArmResult, ExpGold } from "./types.js";

const execFileP = promisify(execFile);

// ---------------------------------------------------------------------------------------------
// Sites

export interface RevisitPage {
  url: string;
  pageId: string;
  origin: "gold" | "sibling";
  needle?: string;
  gold?: ExpGold;
}

export interface RevisitSite {
  id: string;
  host: string;
  template: string;
  pages: RevisitPage[];
}

export interface BuildOpts {
  minPages: number;
  maxPages: number;
  maxSites?: number;
}

const bareHost = (h: string): string => h.toLowerCase().replace(/^www\./, "");

export function siteKey(url: string): { host: string; template: string; id: string } | null {
  try {
    const u = new URL(url);
    const host = bareHost(u.hostname);
    const template = pathTemplateOf(u.pathname);
    return { host, template, id: `${host} ${template}` };
  } catch {
    return null;
  }
}

/** Gold pages grouped by host + path template, in file order. */
export function groupGold(gold: ExpGold[]): Map<string, { host: string; template: string; pages: ExpGold[] }> {
  const m = new Map<string, { host: string; template: string; pages: ExpGold[] }>();
  for (const g of gold) {
    const k = siteKey(g.url);
    if (!k) continue;
    const e = m.get(k.id) ?? { host: k.host, template: k.template, pages: [] };
    e.pages.push(g);
    m.set(k.id, e);
  }
  return m;
}

/** Sites with at least `minPages` pages: gold pages first, then same-pattern siblings, capped. */
export function buildSites(gold: ExpGold[], siblings: Record<string, string[]>, o: BuildOpts): RevisitSite[] {
  const sites: Array<RevisitSite & { goldN: number }> = [];
  for (const [id, grp] of groupGold(gold)) {
    const pages: RevisitPage[] = grp.pages.slice(0, o.maxPages).map((g) => ({
      url: g.url, pageId: g.pageId, origin: "gold" as const,
      ...(g.data?.needle ? { needle: g.data.needle } : {}), gold: g,
    }));
    const have = new Set(pages.map((p) => p.url));
    let n = 0;
    for (const u of siblings[id] ?? []) {
      if (pages.length >= o.maxPages) break;
      if (have.has(u)) continue;
      have.add(u);
      pages.push({ url: u, pageId: `sib-${id.replace(/\W+/g, "_")}-${++n}`, origin: "sibling" });
    }
    if (pages.length >= o.minPages) sites.push({ id, host: grp.host, template: grp.template, pages, goldN: grp.pages.length });
  }
  sites.sort((a, b) => b.goldN - a.goldN);
  return sites.slice(0, o.maxSites ?? sites.length).map(({ goldN: _g, ...s }) => s);
}

// ---------------------------------------------------------------------------------------------
// Parsing and scoring one visit

export interface ParsedVisit {
  via: string | null;
  tier: number | null;
  claimedSuccess: boolean;
  dataNonEmpty: boolean;
  /** The learned artifact (or registry template, or read recipe) that answered this visit. */
  reused: "api" | "extractor" | "recipe" | null;
  /** A learned artifact was tried and failed verification. */
  staleArtifact: "api" | "extractor" | "recipe" | null;
  learned: { api: boolean; extractor: boolean } | null;
  path: string[];
  llmCalls: number;
  costUsd: number;
  bytes: number;
  payload: string;
  error?: string;
}

function isEmptyValue(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "object") return Object.keys(v as object).length === 0;
  return false;
}

interface Attempt {
  tier?: number;
  via?: string;
  ok?: boolean;
  reason?: string;
  artifact?: { kind?: string; ok?: boolean };
}

export function parseVisitOutcome(r: McpCall): ParsedVisit {
  const bytes = Buffer.byteLength(r.text);
  const fail = (error: string): ParsedVisit => ({
    via: null, tier: null, claimedSuccess: false, dataNonEmpty: false, reused: null, staleArtifact: null,
    learned: null, path: [], llmCalls: 0, costUsd: 0, bytes, payload: "", error: error.slice(0, 500),
  });
  let j: Record<string, unknown>;
  try {
    const v = JSON.parse(r.text);
    if (!v || typeof v !== "object" || Array.isArray(v)) return fail(r.text);
    j = v as Record<string, unknown>;
  } catch {
    return fail(r.text);
  }
  if (r.isError) return fail(typeof j.error === "string" ? j.error : r.text);
  const attempts = (Array.isArray(j.attempts) ? j.attempts : []) as Attempt[];
  const via = typeof j.via === "string" ? j.via : null;
  const dataNonEmpty = !isEmptyValue(j.data);
  const claimedSuccess = j.blocked === false && dataNonEmpty;
  const kindOf = (k?: string): "api" | "extractor" | "recipe" | null => (k === "api" || k === "extractor" || k === "recipe" ? k : null);
  const winner = [...attempts].reverse().find((a) => a.ok === true);
  let reused = claimedSuccess ? kindOf(winner?.artifact?.ok ? winner.artifact.kind : undefined) : null;
  if (claimedSuccess && reused === null) reused = j.route === "recipe" ? "recipe" : via === "api-replay" ? "api" : via === "extract" ? "extractor" : null;
  const stale = attempts.find((a) => a.artifact && a.artifact.ok === false);
  const l = j.learned as { api?: boolean; extractor?: boolean } | undefined;
  return {
    via, tier: typeof j.tier === "number" ? j.tier : null, claimedSuccess, dataNonEmpty, reused,
    staleArtifact: reused ? null : kindOf(stale?.artifact?.kind),
    learned: l ? { api: l.api === true, extractor: l.extractor === true } : null,
    path: attempts.map((a) => `t${String(a.tier)}:${String(a.via)}:${a.ok ? "ok" : String(a.reason ?? "fail")}`.slice(0, 80)),
    llmCalls: attempts.filter((a) => a.via === "agent" || a.via === "som" || a.via === "vision").length,
    costUsd: typeof j.costUsd === "number" ? j.costUsd : 0,
    bytes,
    payload: claimedSuccess ? JSON.stringify(j.data) : "",
  };
}

export interface VisitScore {
  correct: boolean | null;
  weakOk: boolean | null;
  signal: "gold" | "weak";
}

/** Gold page with a scored data task: score.ts decides. Otherwise the weak signal: non-empty data from a successful call. */
export function scoreVisit(page: RevisitPage, v: ParsedVisit): VisitScore {
  const g = page.gold;
  const eligible = g?.data !== undefined && (g.status.data === "agreed" || g.status.data === "adjudicated");
  if (g && eligible) {
    const r: ArmResult = {
      arm: "B-branch", round: 0, pageId: g.pageId, url: g.url, startedAt: "",
      blocked: null, markdown: null, fields: null, latencyMs: 0, browserSeconds: 0, bytesFetched: 0, path: [],
      data: v.error ? null : { claimedSuccess: v.claimedSuccess, payload: v.payload },
      ...(v.error ? { error: v.error } : {}),
    };
    const t = scorePage(g, r).tasks.data;
    if (t) return { correct: t.correct, weakOk: null, signal: "gold" };
  }
  return { correct: null, weakOk: v.claimedSuccess && v.dataNonEmpty, signal: "weak" };
}

// ---------------------------------------------------------------------------------------------
// Server environment

/**
 * The child environment: arms.ts armEnv (no LLM, captcha, proxy or unblocker credentials) with the
 * revisit database. `allowLlm` hands the Anthropic key back so the key-dependent paths (toolgen
 * extractors, agent rungs) can be measured; nothing else is let through.
 */
export function revisitEnv(base: Record<string, string | undefined>, url: string, dbUrl: string, allowLlm: boolean): Record<string, string | undefined> {
  const env = armEnv(base, url, dbUrl);
  if (allowLlm && base.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = base.ANTHROPIC_API_KEY;
  return env;
}

// ---------------------------------------------------------------------------------------------
// Running a site

export interface VisitRecord {
  site: string;
  host: string;
  mode: "warm" | "cold";
  visit: number;
  url: string;
  pageId: string;
  origin: "gold" | "sibling";
  latencyMs: number;
  browserSeconds: number;
  bytes: number;
  llmCalls: number;
  llmTokens: number;
  /** USD the ladder's paid rungs reported (0 without an LLM key). */
  costUsd?: number;
  path: string[];
  via: string | null;
  tier: number | null;
  claimedSuccess: boolean;
  dataNonEmpty: boolean;
  reused: "api" | "extractor" | "recipe" | null;
  staleArtifact: "api" | "extractor" | "recipe" | null;
  learnedApi: boolean;
  learnedExtractor: boolean;
  signal: "gold" | "weak";
  correct: boolean | null;
  weakOk: boolean | null;
  /** Server start + MCP handshake, cold mode only. */
  startupMs?: number;
  error?: string;
}

export interface RunDeps {
  openSession: () => Promise<McpSession>;
  /** Wipe everything the registry learned (capability memory + stored templates). */
  resetState: () => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  gapMs: number;
  timeoutMs: number;
  /** Per-acquire USD cap passed to the ladder (only matters with an LLM key). */
  maxUsd?: number;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const t = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error(`timeout after ${ms}ms`)), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

async function visitOnce(site: RevisitSite, page: RevisitPage, idx: number, mode: "warm" | "cold", s: McpSession, d: RunDeps, startupMs?: number): Promise<VisitRecord> {
  const b0 = safeBrowser(s);
  const t0 = d.now();
  let parsed: ParsedVisit;
  try {
    const args: Record<string, unknown> = { url: page.url, ...(page.needle !== undefined ? { needle: page.needle } : {}), ...(d.maxUsd !== undefined ? { maxUsd: d.maxUsd } : {}) };
    parsed = parseVisitOutcome(await withTimeout(s.call("hypercrawl_acquire", args, d.timeoutMs), d.timeoutMs));
  } catch (e) {
    parsed = {
      via: null, tier: null, claimedSuccess: false, dataNonEmpty: false, reused: null, staleArtifact: null,
      learned: null, path: [], llmCalls: 0, costUsd: 0, bytes: 0, payload: "", error: e instanceof Error ? e.message : String(e),
    };
  }
  const latencyMs = d.now() - t0;
  const sc = scoreVisit(page, parsed);
  return {
    site: site.id, host: site.host, mode, visit: idx + 1, url: page.url, pageId: page.pageId, origin: page.origin,
    latencyMs, browserSeconds: Math.max(0, safeBrowser(s) - b0), bytes: parsed.bytes,
    llmCalls: parsed.llmCalls, llmTokens: 0, costUsd: parsed.costUsd, path: parsed.path, via: parsed.via, tier: parsed.tier,
    claimedSuccess: parsed.claimedSuccess, dataNonEmpty: parsed.dataNonEmpty, reused: parsed.reused,
    staleArtifact: parsed.staleArtifact, learnedApi: parsed.learned?.api === true, learnedExtractor: parsed.learned?.extractor === true,
    signal: sc.signal, correct: sc.correct, weakOk: sc.weakOk,
    ...(startupMs !== undefined ? { startupMs } : {}),
    ...(parsed.error ? { error: parsed.error } : {}),
  };
}

function safeBrowser(s: McpSession): number {
  try {
    return s.browserSeconds();
  } catch {
    return 0;
  }
}

/** warm: one persistent server, learned state reset once. cold: a fresh server and wiped state per visit. */
export async function runSite(site: RevisitSite, mode: "warm" | "cold", d: RunDeps): Promise<VisitRecord[]> {
  const out: VisitRecord[] = [];
  if (mode === "warm") {
    await d.resetState();
    const s = await d.openSession();
    try {
      for (let i = 0; i < site.pages.length; i++) {
        if (i > 0) await d.sleep(d.gapMs);
        out.push(await visitOnce(site, site.pages[i]!, i, "warm", s, d));
      }
    } finally {
      await s.close().catch(() => {});
    }
    return out;
  }
  for (let i = 0; i < site.pages.length; i++) {
    if (i > 0) await d.sleep(d.gapMs);
    await d.resetState();
    const t0 = d.now();
    const s = await d.openSession();
    const startupMs = d.now() - t0;
    try {
      out.push(await visitOnce(site, site.pages[i]!, i, "cold", s, d, startupMs));
    } finally {
      await s.close().catch(() => {});
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Summary

export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const a = [...xs].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m]! : (a[m - 1]! + a[m]!) / 2;
}

export interface Agg {
  n: number;
  latencyMs: number | null;
  browserSeconds: number | null;
  bytes: number | null;
  reuseRate: number | null;
  goldCorrect: { ok: number; of: number };
  weakOk: { ok: number; of: number };
  errors: number;
}

function agg(rows: VisitRecord[]): Agg {
  const gold = rows.filter((r) => r.signal === "gold");
  const weak = rows.filter((r) => r.signal === "weak");
  return {
    n: rows.length,
    latencyMs: median(rows.map((r) => r.latencyMs)),
    browserSeconds: median(rows.map((r) => r.browserSeconds)),
    bytes: median(rows.map((r) => r.bytes)),
    reuseRate: rows.length ? rows.filter((r) => r.reused !== null).length / rows.length : null,
    goldCorrect: { ok: gold.filter((r) => r.correct === true).length, of: gold.length },
    weakOk: { ok: weak.filter((r) => r.weakOk === true).length, of: weak.length },
    errors: rows.filter((r) => r.error !== undefined).length,
  };
}

export interface SiteSummary {
  site: string;
  host: string;
  pages: number;
  warm: { first: Agg; later: Agg };
  cold: Agg | null;
}

export interface Summary {
  sites: SiteSummary[];
  overall: { sites: number; sitesWithReuse: number; warm: { first: Agg; later: Agg }; cold: Agg | null };
}

export function summarize(rows: VisitRecord[]): Summary {
  const ids = [...new Set(rows.map((r) => r.site))];
  const warmAll = rows.filter((r) => r.mode === "warm");
  const coldAll = rows.filter((r) => r.mode === "cold");
  const sites: SiteSummary[] = ids.map((id) => {
    const w = warmAll.filter((r) => r.site === id);
    const c = coldAll.filter((r) => r.site === id);
    return {
      site: id, host: rows.find((r) => r.site === id)!.host, pages: Math.max(w.length, c.length),
      warm: { first: agg(w.filter((r) => r.visit === 1)), later: agg(w.filter((r) => r.visit > 1)) },
      cold: c.length ? agg(c) : null,
    };
  });
  return {
    sites,
    overall: {
      sites: ids.length,
      sitesWithReuse: ids.filter((id) => warmAll.some((r) => r.site === id && r.visit > 1 && r.reused !== null)).length,
      warm: { first: agg(warmAll.filter((r) => r.visit === 1)), later: agg(warmAll.filter((r) => r.visit > 1)) },
      cold: coldAll.length ? agg(coldAll) : null,
    },
  };
}

const f1 = (x: number | null): string => (x === null ? "-" : x.toFixed(1));
const sec = (ms: number | null): string => (ms === null ? "-" : (ms / 1000).toFixed(2));
const pct = (x: number | null): string => (x === null ? "-" : `${Math.round(x * 100)}%`);
const frac = (c: { ok: number; of: number }): string => (c.of === 0 ? "-" : `${c.ok}/${c.of}`);

export function renderReport(s: Summary, o: { date: string }): string {
  const L: string[] = [];
  L.push(`# Repeat-visit benchmark (${o.date})`, "");
  L.push("Warm = pages of one site visited in sequence on one persistent server (registry on, learned state wiped before the site). Cold = the same pages, each on a fresh server with learned state wiped. Latency is the median call time in seconds; browser-s the median seconds a browser process existed; reuse = visits answered by a learned artifact (API replay, extractor or read recipe); correct = gold data task (dev gold pages), weak = non-empty data from a successful call (sibling pages).", "");
  L.push("| site | pages | visit 1 latency s | visits 2..n latency s | cold latency s | visit 1 browser-s | visits 2..n browser-s | cold browser-s | reuse 2..n | correct v1 | correct 2..n | correct cold | weak 2..n |");
  L.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  const row = (name: string, pages: string, w: { first: Agg; later: Agg }, c: Agg | null): string =>
    `| ${name} | ${pages} | ${sec(w.first.latencyMs)} | ${sec(w.later.latencyMs)} | ${c ? sec(c.latencyMs) : "-"} | ${f1(w.first.browserSeconds)} | ${f1(w.later.browserSeconds)} | ${c ? f1(c.browserSeconds) : "-"} | ${pct(w.later.reuseRate)} | ${frac(w.first.goldCorrect)} | ${frac(w.later.goldCorrect)} | ${c ? frac(c.goldCorrect) : "-"} | ${frac(w.later.weakOk)} |`;
  for (const x of s.sites) L.push(row(x.site, String(x.pages), x.warm, x.cold));
  L.push(row(`**Overall** (${s.overall.sites} sites, ${s.overall.sitesWithReuse} with reuse)`, "", s.overall.warm, s.overall.cold));
  L.push("");
  L.push("## Not measured without an LLM key", "");
  L.push("No ANTHROPIC_API_KEY (or any LLM credential) is reachable from the harness (arms.ts strips them), so every visit here spent 0 LLM calls and 0 tokens. These paths need a key and were not measured: toolgen extract tools (hypercrawl_generate, then hypercrawl_extract and the learned-extractor rung, tier 2), the extractor learned after an agent / set-of-marks / vision win, and the agent, set-of-marks and vision rungs themselves (the first visit on a page no cheap rung can read). Without a key a site whose cheap rungs fail is simply blocked on every visit.", "");
  L.push("With a key, the same plan measures them: `ANTHROPIC_API_KEY=<key> npx tsx bench/exp/revisit.ts run --plan <plan.json> --out <dir>-llm --allow-llm --max-usd 0.25`. `--allow-llm` stops the harness stripping the key from the server environment; LLM-rung counts and USD are then read from each outcome's ledger (token counts are not exposed by the acquire outcome, so llmTokens stays 0).", "");
  return L.join("\n") + "\n";
}

// ---------------------------------------------------------------------------------------------
// CLI

export interface CliArgs {
  cmd: "plan" | "run" | "report";
  gold?: string;
  plan?: string;
  out?: string;
  db: string;
  gapMs: number;
  timeoutMs: number;
  cold: boolean;
  discover: boolean;
  maxSites: number;
  minPages: number;
  maxPages: number;
  targetPages: number;
  only?: string;
  allowLlm: boolean;
  maxUsd?: number;
}

export const DEFAULT_DB = "postgres://hc@127.0.0.1:54329/revisit";

export function parseArgs(argv: string[]): CliArgs {
  const [cmd, ...rest] = argv;
  if (cmd !== "plan" && cmd !== "run" && cmd !== "report") throw new Error(`unknown command "${cmd ?? ""}" (expected plan, run or report)`);
  const { values } = nodeParseArgs({
    args: rest,
    options: {
      gold: { type: "string" }, plan: { type: "string" }, out: { type: "string" }, db: { type: "string" },
      "gap-ms": { type: "string" }, "timeout-ms": { type: "string" }, "max-sites": { type: "string" },
      "min-pages": { type: "string" }, "max-pages": { type: "string" }, "target-pages": { type: "string" }, only: { type: "string" },
      "no-cold": { type: "boolean" }, "no-discover": { type: "boolean" }, "allow-llm": { type: "boolean" }, "max-usd": { type: "string" },
    },
  });
  const num = (v: string | undefined, name: string, def: number): number => {
    if (v === undefined) return def;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a non-negative integer`);
    return n;
  };
  const need = (k: string): void => {
    if (!values[k as keyof typeof values]) throw new Error(`--${k} is required for ${cmd}`);
  };
  if (cmd === "plan") ["gold", "out"].forEach(need);
  if (cmd === "run") ["plan", "out"].forEach(need);
  if (cmd === "report") need("out");
  return {
    cmd,
    ...(values.gold ? { gold: values.gold } : {}), ...(values.plan ? { plan: values.plan } : {}), ...(values.out ? { out: values.out } : {}),
    db: values.db ?? process.env.REVISIT_DB ?? DEFAULT_DB,
    gapMs: num(values["gap-ms"], "gap-ms", 1500), timeoutMs: num(values["timeout-ms"], "timeout-ms", DEFAULT_TIMEOUT_MS),
    cold: !values["no-cold"], discover: !values["no-discover"],
    maxSites: num(values["max-sites"], "max-sites", 25), minPages: num(values["min-pages"], "min-pages", 3),
    maxPages: num(values["max-pages"], "max-pages", 5), targetPages: num(values["target-pages"], "target-pages", 4),
    ...(values.only ? { only: values.only } : {}),
    allowLlm: values["allow-llm"] === true,
    ...(values["max-usd"] !== undefined ? { maxUsd: Number(values["max-usd"]) } : {}),
  };
}

async function planCmd(a: CliArgs): Promise<void> {
  const gold = loadGold(a.gold!);
  const siblings: Record<string, string[]> = {};
  if (a.discover) {
    for (const [id, g] of groupGold(gold)) {
      if (g.pages.length < 2 || g.pages.length >= a.targetPages) continue;
      const found = await discoverSiblings(
        { host: g.host, template: g.template, known: g.pages.map((p) => p.url), want: a.targetPages - g.pages.length },
        { fetchText: fetchTextReal },
      );
      if (found.length) siblings[id] = found;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  const sites = buildSites(gold, siblings, { minPages: a.minPages, maxPages: a.maxPages, maxSites: a.maxSites });
  mkdirSync(dirname(resolve(a.out!)), { recursive: true });
  writeFileSync(a.out!, JSON.stringify({ createdAt: new Date().toISOString(), sites }, null, 1));
  console.log(`plan: ${sites.length} sites, ${sites.reduce((n, s) => n + s.pages.length, 0)} pages (${sites.reduce((n, s) => n + s.pages.filter((p) => p.origin === "sibling").length, 0)} siblings) -> ${a.out}`);
}

async function psql(db: string, sql: string): Promise<void> {
  await execFileP("psql", ["-v", "ON_ERROR_STOP=1", "-q", db, "-c", sql]);
}

async function runCmd(a: CliArgs): Promise<void> {
  const here = dirname(fileURLToPath(import.meta.url));
  const root = resolve(here, "../..");
  const plan = JSON.parse(readFileSync(a.plan!, "utf8")) as { sites: RevisitSite[] };
  mkdirSync(a.out!, { recursive: true });
  const jsonl = join(a.out!, "visits.jsonl");
  const done = new Set<string>();
  if (existsSync(jsonl)) {
    const counts = new Map<string, number>();
    for (const l of readFileSync(jsonl, "utf8").split("\n")) {
      if (!l.trim()) continue;
      try {
        const r = JSON.parse(l) as VisitRecord;
        counts.set(`${r.site}|${r.mode}`, (counts.get(`${r.site}|${r.mode}`) ?? 0) + 1);
      } catch { /* torn line */ }
    }
    for (const s of plan.sites) for (const m of ["warm", "cold"]) if ((counts.get(`${s.id}|${m}`) ?? 0) >= s.pages.length) done.add(`${s.id}|${m}`);
  }
  for (const site of plan.sites) {
    if (a.only && !site.id.includes(a.only)) continue;
    const deps: RunDeps = {
      openSession: () => openMcpSession({ root, env: revisitEnv(process.env, site.pages[0]!.url, a.db, a.allowLlm) }),
      resetState: () => psql(a.db, "TRUNCATE hypercrawl.capability_memory, hypercrawl.registry_entries"),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: () => Date.now(), gapMs: a.gapMs, timeoutMs: a.timeoutMs,
      ...(a.maxUsd !== undefined ? { maxUsd: a.maxUsd } : {}),
    };
    for (const mode of a.cold ? (["warm", "cold"] as const) : (["warm"] as const)) {
      if (done.has(`${site.id}|${mode}`)) continue;
      const rows = await runSite(site, mode, deps);
      for (const r of rows) appendFileSync(jsonl, JSON.stringify(r) + "\n");
      console.log(`${site.id} ${mode}: ${rows.map((r) => `${r.via ?? "ERR"}${r.reused ? "*" : ""}/${(r.latencyMs / 1000).toFixed(1)}s`).join(" ")}`);
    }
  }
  reportCmd(a);
}

function reportCmd(a: CliArgs): void {
  const rows = readFileSync(join(a.out!, "visits.jsonl"), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as VisitRecord);
  const s = summarize(rows);
  writeFileSync(join(a.out!, "summary.json"), JSON.stringify(s, null, 1));
  writeFileSync(join(a.out!, "report.md"), renderReport(s, { date: new Date().toISOString().slice(0, 10) }));
  console.log(`report -> ${join(a.out!, "report.md")}`);
}

async function main(): Promise<void> {
  const a = parseArgs(process.argv.slice(2));
  if (a.cmd === "plan") await planCmd(a);
  else if (a.cmd === "run") await runCmd(a);
  else reportCmd(a);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
