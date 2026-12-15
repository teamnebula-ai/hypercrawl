/**
 * Phase 5 holdout URL sampler (docs/prd/10x-phase5-experiment.md §4, §12).
 *
 *   npx tsx bench/exp/sample.ts --ranked <csv> --out <dir> --seed 42 \
 *       [--exclude <gold.json,manifest.json,sampled.json,...>] [--exclude-manifest bench/corpus/manifest.json] \
 *       [--max-sites 2500] [--max-minutes 75] \
 *       [--concurrency 16] [--delay-ms 1000]
 *
 * Draws random sites from a Tranco-style `rank,domain` list (stratified by rank bucket, seeded),
 * probes each politely (robots.txt for the capture UA token, <= 1 request/second per host, a
 * handful of requests per site), assigns strata and writes sampled.json, capture-ready list
 * files and sample-stats.json. Resumable: every probed site is appended to probe-log.jsonl.
 *
 * The challenge detector below is deliberately its own small implementation: packages/core's
 * looksBlocked is the system under test and must not be used to build the holdout.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { CAPTURE_UA, CAPTURE_UA_TOKEN, type Category } from "../live/corpus.js";
import { parseRobots, robotsCrawlDelaySeconds } from "../../packages/core/src/robots.js";
import type { SampledUrl, Stratum } from "./types.js";

// ---------------------------------------------------------------------------
// Constants

export const QUOTAS: Record<Stratum, number> = {
  article: 45,
  product: 45,
  listing: 40,
  job: 30,
  docs: 35,
  spa: 40,
  challenge: 40,
  nonEnglish: 25,
};
const PAGE_TYPES: readonly Category[] = ["article", "product", "listing", "job", "docs"];
const LIST_FILES: readonly Stratum[] = ["article", "product", "listing", "job", "docs", "spa", "challenge", "nonEnglish"];
const BUCKETS = ["top-1k", "1k-10k", "10k-100k", "100k-1M"] as const;
type Bucket = (typeof BUCKETS)[number];

const MAX_CRAWL_DELAY_S = 30;
const TIMEOUT_MS = 15_000;
const ROBOTS_CAP = 512 * 1024;
const HOME_CAP = 400 * 1024;
const SITEMAP_CAP = 3 * 1024 * 1024;
const PER_HOST_CAP = 2;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
export interface SamplerDeps {
  fetch: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

// ---------------------------------------------------------------------------
// Pure helpers

export interface RankedSite {
  rank: number;
  domain: string;
}

export function parseRanked(text: string): RankedSite[] {
  const out: RankedSite[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const comma = line.indexOf(",");
    if (comma < 0) continue;
    const rank = Number(line.slice(0, comma).trim().replace(/^"|"$/g, ""));
    const domain = line.slice(comma + 1).trim().replace(/^"|"$/g, "").toLowerCase();
    if (!Number.isInteger(rank) || rank < 1) continue;
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain)) continue;
    out.push({ rank, domain });
  }
  return out;
}

export function bucketOf(rank: number): Bucket {
  if (rank <= 1000) return "top-1k";
  if (rank <= 10_000) return "1k-10k";
  if (rank <= 100_000) return "10k-100k";
  return "100k-1M";
}

const SECOND_LEVEL = new Set(["co", "com", "org", "net", "gov", "ac", "edu", "or", "ne", "go"]);
/** Heuristic registrable domain (no public-suffix list): strips www., keeps 2 labels, or 3 under co.uk-style suffixes. */
export function registrableDomain(host: string): string {
  const labels = host.toLowerCase().replace(/\.$/, "").replace(/^www\./, "").split(".");
  if (labels.length <= 2) return labels.join(".");
  const tld = labels[labels.length - 1]!;
  const sld = labels[labels.length - 2]!;
  if (tld.length === 2 && SECOND_LEVEL.has(sld)) return labels.slice(-3).join(".");
  return labels.slice(-2).join(".");
}

/** mulberry32 */
export function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffled<T>(items: readonly T[], rng: () => number): T[] {
  const a = items.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

function hash32(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const CHALLENGE_STATUSES = new Set([403, 429, 503]);
const CHALLENGE_HEADERS = ["cf-mitigated", "x-datadome", "x-datadome-response", "x-amzn-waf-action", "x-sucuri-block", "x-px-blocked"];
const CHALLENGE_BODY =
  /just a moment|cf-chl|challenge-platform|attention required|checking your browser|enable javascript and cookies|ddos protection by|_incapsula_|incapsula incident|px-captcha|perimeterx|datadome|geo\.captcha-delivery|request unsuccessful|access denied[\s\S]{0,400}reference #|sucuri website firewall|are you a human|verify you are (a )?human|captcha/i;

export function detectChallenge(r: { status: number; headers: Headers; body: string }): boolean {
  if (!CHALLENGE_STATUSES.has(r.status)) return false;
  for (const h of CHALLENGE_HEADERS) if (r.headers.has(h)) return true;
  return CHALLENGE_BODY.test(r.body.slice(0, 64 * 1024));
}

export function detectSpa(htmlText: string): boolean {
  const inlineBytes = (htmlText.match(/<script\b(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/gi) ?? []).reduce((n, s) => n + s.length, 0);
  const scriptSrc = (htmlText.match(/<script\b[^>]*\bsrc=/gi) ?? []).length;
  const visible = htmlText
    .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&[a-z#0-9]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (visible.length >= 300) return false;
  const mount = /<(div|main|app-root)\b[^>]*\bid\s*=\s*["']?(root|app|__next|__nuxt|app-root|svelte|react-root|q-app)\b/i.test(htmlText) || /<app-root\b/i.test(htmlText);
  return mount || scriptSrc >= 3 || inlineBytes > 50_000;
}

export function htmlLang(htmlText: string): string | null {
  const m = /<html\b[^>]*?\blang\s*=\s*["']?([A-Za-z][A-Za-z0-9_-]*)/i.exec(htmlText.slice(0, 8192));
  return m ? m[1]!.toLowerCase() : null;
}

const ASSET = /\.(jpe?g|png|gif|webp|svg|ico|pdf|xml|zip|gz|js|css|mp4|mp3|woff2?|json|txt)$/i;
export function classifyUrl(url: string): Category | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const p = u.pathname;
  if (ASSET.test(p)) return null;
  const host = u.hostname.toLowerCase();
  if (/^docs\./.test(host) && /^\/[^/]+/.test(p)) return "docs";
  if (/\/(docs|documentation|reference|api)\/[^/]+/i.test(p)) return "docs";
  if (/\/jobs?\/[^/]+/i.test(p) || /\/careers\/[^/]+/i.test(p)) return "job";
  if (/(^|\.)(greenhouse\.io|lever\.co)$/.test(host) && /^\/[^/]+\/[^/]+/.test(p)) return "job";
  if (/\/(products?|dp|p|items?)\/[^/]+/i.test(p)) return "product";
  if (/\/(category|categories|collections|tags?|c)\/[^/]+/i.test(p) || /^\/search\/?$/i.test(p)) return "listing";
  if (/\/(blog|news|articles?)\/[^/]+/i.test(p) || /\/(19|20)\d\d\/[^/]+/.test(p)) return "article";
  return null;
}

function decodeXml(s: string): string {
  return s
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

export function parseSitemap(xml: string): { kind: "index" | "urlset"; locs: string[] } {
  const kind = /<sitemapindex\b/i.test(xml) ? "index" : "urlset";
  const locs: string[] = [];
  const re = /<loc>\s*([\s\S]*?)\s*<\/loc>/gi;
  for (let m = re.exec(xml); m; m = re.exec(xml)) locs.push(decodeXml(m[1]!));
  return { kind, locs };
}

// ---------------------------------------------------------------------------
// Probing one site

export interface SitePick {
  url: string;
  category: Category;
  stratum: Stratum;
}
export type ProbeResult =
  | { kind: "skip"; reason: string; robotsRefused?: boolean; requests: number }
  | { kind: "sampled"; stratum: Stratum; picks: SitePick[]; requests: number };

export interface ProbeOptions {
  delayMs: number;
  /** Hard cap on HTTP requests for one site (~4 normally; 5 leaves room for a second robots.txt after a host redirect). */
  maxRequests: number;
  seed: number;
}

class Budget extends Error {}
class Skip extends Error {
  constructor(public reason: string, public robotsRefused = false) {
    super(reason);
  }
}

interface Robots {
  isAllowed: (p: string) => boolean;
  sitemaps: string[];
}

function robotsSitemaps(txt: string): string[] {
  const out: string[] = [];
  for (const line of txt.split(/\r?\n/)) {
    const m = /^\s*sitemap\s*:\s*(\S+)/i.exec(line);
    if (m) out.push(m[1]!);
  }
  return out;
}

async function readCapped(res: Response, cap: number): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, cap);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let out = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    out += dec.decode(value, { stream: true });
    if (bytes >= cap) {
      await reader.cancel().catch(() => {});
      break;
    }
  }
  return out.slice(0, cap);
}

export async function probeSite(
  domain: string,
  deps: SamplerDeps,
  opts: ProbeOptions,
  remaining: (s: Stratum) => number,
): Promise<ProbeResult> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const rng = makeRng((opts.seed ^ hash32(domain)) >>> 0);
  let requests = 0;
  const gates = new Map<string, { next: number; delay: number }>();
  const robots = new Map<string, Robots>();

  async function get(url: string, cap: number, accept: string) {
    if (requests >= opts.maxRequests) throw new Budget("request budget");
    const host = new URL(url).host;
    let g = gates.get(host);
    if (!g) {
      g = { next: 0, delay: opts.delayMs };
      gates.set(host, g);
    }
    const at = Math.max(now(), g.next);
    g.next = at + g.delay;
    if (at > now()) await sleep(at - now());
    requests++;
    const res = await deps.fetch(url, {
      headers: { "user-agent": CAPTURE_UA, accept },
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await readCapped(res, cap);
    return { status: res.status, headers: res.headers, body, finalUrl: res.url || url };
  }

  async function loadRobots(url: string): Promise<void> {
    const origin = new URL(url).origin;
    let r;
    try {
      r = await get(`${origin}/robots.txt`, ROBOTS_CAP, "text/plain,*/*;q=0.5");
    } catch (e) {
      if (e instanceof Budget) throw e;
      throw new Skip("robots-unreachable", true);
    }
    let parsed: Robots;
    if (r.status >= 200 && r.status < 300) {
      if (/^\s*</.test(r.body)) parsed = { isAllowed: () => true, sitemaps: [] };
      else {
        const delay = robotsCrawlDelaySeconds(r.body, CAPTURE_UA_TOKEN);
        if (delay !== undefined && delay > MAX_CRAWL_DELAY_S) throw new Skip("crawl-delay-too-long", true);
        if (delay !== undefined) {
          const g = gates.get(new URL(url).host);
          if (g) g.delay = Math.max(g.delay, delay * 1000);
        }
        parsed = { isAllowed: parseRobots(r.body, CAPTURE_UA_TOKEN), sitemaps: robotsSitemaps(r.body) };
      }
    } else if (r.status >= 400 && r.status < 500) parsed = { isAllowed: () => true, sitemaps: [] };
    else throw new Skip("robots-unreachable", true);
    robots.set(new URL(url).host, parsed);
    robots.set(new URL(r.finalUrl).host, parsed);
  }

  const pq = (u: URL) => u.pathname + u.search;
  const result = (kind: "skip" | "sampled", rest: object) => ({ kind, ...rest, requests }) as ProbeResult;

  try {
    const home = `https://${domain}/`;
    await loadRobots(home);
    if (!robots.get(domain)!.isAllowed("/")) throw new Skip("robots-disallow", true);

    let h;
    try {
      h = await get(home, HOME_CAP, "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5");
    } catch (e) {
      if (e instanceof Budget) throw e;
      throw new Skip("homepage-unreachable");
    }
    const fin = new URL(h.finalUrl);
    if (registrableDomain(fin.hostname) !== registrableDomain(domain)) throw new Skip("offsite-redirect");
    if (!robots.has(fin.host)) await loadRobots(h.finalUrl);
    const finRobots = robots.get(fin.host)!;
    if (!finRobots.isAllowed(pq(fin))) throw new Skip("robots-disallow", true);

    const pick = (url: string, category: Category, stratum: Stratum): ProbeResult =>
      result("sampled", { stratum, picks: [{ url, category, stratum }] });

    if (detectChallenge(h)) {
      if (remaining("challenge") <= 0) throw new Skip("stratum-full:challenge");
      return pick(home, "challenge", "challenge");
    }
    if (h.status < 200 || h.status >= 300) throw new Skip(`homepage-http-${h.status}`);
    const ct = h.headers.get("content-type");
    if (ct && !/html|xml/i.test(ct)) throw new Skip("homepage-not-html");

    if (detectSpa(h.body)) {
      if (remaining("spa") <= 0) throw new Skip("stratum-full:spa");
      return pick(home, "spa", "spa");
    }
    const lang = htmlLang(h.body);
    const nonEnglish = lang !== null && !lang.startsWith("en");
    if (nonEnglish && remaining("nonEnglish") <= 0) throw new Skip("stratum-full:nonEnglish");
    if (!nonEnglish && !PAGE_TYPES.some((c) => remaining(c) > 0)) throw new Skip("stratum-full:category");

    // Sitemap: robots Sitemap: line on this host, else /sitemap.xml.
    const declared = finRobots.sitemaps.find((s) => {
      try {
        const u = new URL(s);
        return u.host === fin.host && !/\.gz$/i.test(u.pathname);
      } catch {
        return false;
      }
    });
    const smUrl = declared ?? `${fin.origin}/sitemap.xml`;
    const fetchSitemap = async (url: string) => {
      try {
        const r = await get(url, SITEMAP_CAP, "application/xml,text/xml,*/*;q=0.5");
        return r.status >= 200 && r.status < 300 ? parseSitemap(r.body) : null;
      } catch (e) {
        if (e instanceof Budget) throw e;
        return null;
      }
    };
    let sm = await fetchSitemap(smUrl);
    if (!sm) throw new Skip("no-sitemap");
    if (sm.kind === "index") {
      const children = sm.locs.filter((l) => {
        try {
          const u = new URL(l);
          return u.host === fin.host && !/\.gz$/i.test(u.pathname) && finRobots.isAllowed(pq(u));
        } catch {
          return false;
        }
      });
      const hint = /post|product|article|page|job|doc|item|blog|news/i;
      const ordered = shuffled(children, rng).sort((a, b) => Number(hint.test(b)) - Number(hint.test(a)));
      if (ordered.length === 0) throw new Skip("no-sitemap");
      sm = await fetchSitemap(ordered[0]!);
      if (!sm || sm.kind !== "urlset") throw new Skip("no-sitemap");
    }

    const seen = new Set<string>();
    const cands: { url: string; category: Category }[] = [];
    for (const loc of shuffled(sm.locs, rng)) {
      let u: URL;
      try {
        u = new URL(loc);
      } catch {
        continue;
      }
      if (u.protocol !== "https:" && u.protocol !== "http:") continue;
      if (registrableDomain(u.hostname) !== registrableDomain(domain)) continue;
      const rb = robots.get(u.host);
      if (!rb || !rb.isAllowed(pq(u))) continue;
      if (u.pathname === "/" || seen.has(u.href)) continue;
      const category = classifyUrl(u.href);
      if (!category) continue;
      seen.add(u.href);
      cands.push({ url: u.href, category });
    }
    if (cands.length === 0) throw new Skip("no-classifiable-url");

    const stratumOf = (c: Category): Stratum => (nonEnglish ? "nonEnglish" : c);
    const picked: SitePick[] = [];
    const count = new Map<Stratum, number>();
    while (picked.length < PER_HOST_CAP) {
      let best: { url: string; category: Category } | undefined;
      let bestScore = 0;
      for (const c of cands) {
        if (picked.some((p) => p.url === c.url)) continue;
        const st = stratumOf(c.category);
        const score = remaining(st) - (count.get(st) ?? 0);
        if (score > bestScore) {
          best = c;
          bestScore = score;
        }
      }
      if (!best) break;
      const st = stratumOf(best.category);
      picked.push({ url: best.url, category: best.category, stratum: st });
      count.set(st, (count.get(st) ?? 0) + 1);
    }
    if (picked.length === 0) throw new Skip(nonEnglish ? "no-classifiable-url" : "stratum-full:category");
    return result("sampled", { stratum: picked[0]!.stratum, picks: picked });
  } catch (e) {
    if (e instanceof Skip) return result("skip", { reason: e.reason, ...(e.robotsRefused ? { robotsRefused: true } : {}) });
    if (e instanceof Budget) return result("skip", { reason: "request-budget" });
    return result("skip", { reason: `error:${e instanceof Error ? e.name : "unknown"}` });
  }
}

// ---------------------------------------------------------------------------
// Orchestration

export interface SamplerOptions {
  ranked: RankedSite[];
  excludeHosts: Set<string>;
  outDir: string;
  seed: number;
  quotas: Record<Stratum, number>;
  maxSites: number;
  maxMinutes: number;
  concurrency: number;
  delayMs: number;
}

interface LogEntry {
  domain: string;
  rank: number;
  bucket: Bucket;
  outcome: "sampled" | "skipped";
  reason?: string;
  robotsRefused?: boolean;
  requests: number;
  urls: SampledUrl[];
}

export interface SampleStats {
  seed: number;
  sitesProbed: number;
  sitePool: number;
  excludedSites: number;
  perStratum: Record<string, { quota: number; got: number; shortfall: number }>;
  perBucket: Record<string, { probed: number; sampled: number }>;
  skips: Record<string, number>;
  robotsRefusals: number;
  requests: number;
  hostsSampled: number;
  stopReason: "quotas-full" | "max-sites" | "max-minutes" | "exhausted" | "interrupted";
  elapsedMinutes: number;
}

export function buildDrawOrder(opts: Pick<SamplerOptions, "ranked" | "excludeHosts" | "seed">): { order: (RankedSite & { bucket: Bucket })[]; excluded: number } {
  const excl = new Set<string>();
  for (const h of opts.excludeHosts) {
    excl.add(h.toLowerCase().replace(/^www\./, ""));
    excl.add(registrableDomain(h));
  }
  const seen = new Set<string>();
  const byBucket = new Map<Bucket, (RankedSite & { bucket: Bucket })[]>();
  let excluded = 0;
  for (const s of opts.ranked) {
    if (seen.has(s.domain)) continue;
    seen.add(s.domain);
    if (excl.has(s.domain.replace(/^www\./, "")) || excl.has(registrableDomain(s.domain))) {
      excluded++;
      continue;
    }
    const b = bucketOf(s.rank);
    (byBucket.get(b) ?? byBucket.set(b, []).get(b)!).push({ ...s, bucket: b });
  }
  const lists = BUCKETS.map((b, i) => shuffled(byBucket.get(b) ?? [], makeRng((opts.seed * 31 + i + 1) >>> 0)));
  const order: (RankedSite & { bucket: Bucket })[] = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) order.push(l[i]!);
  return { order, excluded };
}

function listText(stratum: Stratum, urls: SampledUrl[]): string {
  const head = `# holdout list: ${stratum}${stratum === "spa" ? " (capture with --render)" : ""}\n# format: URL category (bench/capture.ts --list)\n`;
  return head + urls.map((u) => `${u.url} ${u.category}`).join("\n") + (urls.length ? "\n" : "");
}

export async function runSampler(opts: SamplerOptions, deps: SamplerDeps): Promise<SampleStats> {
  fs.mkdirSync(path.join(opts.outDir, "lists"), { recursive: true });
  const statePath = path.join(opts.outDir, "sampler-state.json");
  const logPath = path.join(opts.outDir, "probe-log.jsonl");
  if (fs.existsSync(statePath)) {
    const prev = JSON.parse(fs.readFileSync(statePath, "utf8")) as { seed: number };
    if (prev.seed !== opts.seed) throw new Error(`out dir was started with seed ${prev.seed}, refusing to resume with seed ${opts.seed}`);
  } else fs.writeFileSync(statePath, JSON.stringify({ seed: opts.seed, version: 1 }) + "\n");

  const entries: LogEntry[] = [];
  const processed = new Set<string>();
  if (fs.existsSync(logPath)) {
    for (const line of fs.readFileSync(logPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as LogEntry;
        entries.push(e);
        processed.add(e.domain);
      } catch {
        /* a torn last line from an interrupted run: that site is re-probed */
      }
    }
  }

  const { order, excluded } = buildDrawOrder(opts);
  const got: Record<string, number> = {};
  const perHost = new Map<string, number>();
  const recount = () => {
    for (const k of Object.keys(got)) delete got[k];
    perHost.clear();
    for (const e of entries) for (const u of e.urls) {
      got[u.stratum] = (got[u.stratum] ?? 0) + 1;
      perHost.set(u.host, (perHost.get(u.host) ?? 0) + 1);
    }
  };
  recount();
  const remaining = (s: Stratum) => (opts.quotas[s] ?? 0) - (got[s] ?? 0);
  const quotasFull = () => (Object.keys(opts.quotas) as Stratum[]).every((s) => remaining(s) <= 0);

  const startedAt = Date.now();
  let started = processed.size;
  let cursor = 0;
  let stopReason: SampleStats["stopReason"] | undefined;
  let interrupted = false;
  let sinceWrite = 0;

  const buildStats = (): SampleStats => {
    const perStratum: SampleStats["perStratum"] = {};
    for (const s of Object.keys(opts.quotas) as Stratum[]) {
      const g = got[s] ?? 0;
      perStratum[s] = { quota: opts.quotas[s], got: g, shortfall: Math.max(0, opts.quotas[s] - g) };
    }
    const perBucket: SampleStats["perBucket"] = {};
    const skips: Record<string, number> = {};
    let robotsRefusals = 0;
    let reqs = 0;
    const hosts = new Set<string>();
    for (const e of entries) {
      const b = (perBucket[e.bucket] ??= { probed: 0, sampled: 0 });
      b.probed++;
      reqs += e.requests;
      if (e.outcome === "sampled") {
        b.sampled++;
        for (const u of e.urls) hosts.add(u.host);
      } else skips[e.reason ?? "unknown"] = (skips[e.reason ?? "unknown"] ?? 0) + 1;
      if (e.robotsRefused) robotsRefusals++;
    }
    return {
      seed: opts.seed,
      sitesProbed: entries.length,
      sitePool: order.length,
      excludedSites: excluded,
      perStratum,
      perBucket,
      skips,
      robotsRefusals,
      requests: reqs,
      hostsSampled: hosts.size,
      stopReason: stopReason ?? "exhausted",
      elapsedMinutes: Math.round(((Date.now() - startedAt) / 60000) * 100) / 100,
    };
  };

  const writeOutputs = (): SampleStats => {
    const all = entries.flatMap((e) => e.urls);
    fs.writeFileSync(path.join(opts.outDir, "sampled.json"), JSON.stringify(all, null, 2) + "\n");
    for (const s of LIST_FILES) {
      fs.writeFileSync(path.join(opts.outDir, "lists", `${s}.txt`), listText(s, all.filter((u) => u.stratum === s)));
    }
    const st = buildStats();
    fs.writeFileSync(path.join(opts.outDir, "sample-stats.json"), JSON.stringify(st, null, 2) + "\n");
    return st;
  };

  const onSigint = () => {
    interrupted = true;
  };
  process.on("SIGINT", onSigint);

  const nextSite = () => {
    if (quotasFull()) return (stopReason ??= "quotas-full"), undefined;
    if (interrupted) return (stopReason ??= "interrupted"), undefined;
    if (Date.now() - startedAt > opts.maxMinutes * 60_000) return (stopReason ??= "max-minutes"), undefined;
    while (cursor < order.length && processed.has(order[cursor]!.domain)) cursor++;
    if (cursor >= order.length) return (stopReason ??= "exhausted"), undefined;
    if (started >= opts.maxSites) return (stopReason ??= "max-sites"), undefined;
    started++;
    return order[cursor++]!;
  };

  const worker = async () => {
    for (let site = nextSite(); site; site = nextSite()) {
      const r = await probeSite(site.domain, deps, { delayMs: opts.delayMs, maxRequests: 5, seed: opts.seed }, remaining);
      const entry: LogEntry = { domain: site.domain, rank: site.rank, bucket: site.bucket, outcome: "skipped", requests: r.requests, urls: [] };
      if (r.kind === "skip") {
        entry.reason = r.reason;
        if (r.robotsRefused) entry.robotsRefused = true;
      } else {
        for (const p of r.picks) {
          const host = new URL(p.url).host;
          if (remaining(p.stratum) <= 0 || (perHost.get(host) ?? 0) >= PER_HOST_CAP) continue;
          const u: SampledUrl = { url: p.url, host, category: p.category, stratum: p.stratum, split: "holdout", frame: `ranked-list:${site.bucket}`, seed: opts.seed };
          entry.urls.push(u);
          got[p.stratum] = (got[p.stratum] ?? 0) + 1;
          perHost.set(host, (perHost.get(host) ?? 0) + 1);
        }
        if (entry.urls.length) entry.outcome = "sampled";
        else entry.reason = `stratum-full:${r.stratum}`;
      }
      entries.push(entry);
      processed.add(site.domain);
      fs.appendFileSync(logPath, JSON.stringify(entry) + "\n");
      if (++sinceWrite >= 25) {
        sinceWrite = 0;
        writeOutputs();
        process.stderr.write(`sample: ${entries.length} sites probed, ${Object.entries(got).map(([k, v]) => `${k}=${v}`).join(" ")}\n`);
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, worker));
  } finally {
    process.off("SIGINT", onSigint);
  }
  if (!stopReason) stopReason = quotasFull() ? "quotas-full" : "exhausted";
  return writeOutputs();
}

// ---------------------------------------------------------------------------
// CLI

function parseArgs(argv: string[]) {
  const a: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i]!;
    if (!x.startsWith("--")) throw new Error(`unexpected argument ${x}`);
    const v = argv[++i];
    if (v === undefined) throw new Error(`${x} needs a value`);
    a[x.slice(2)] = v;
  }
  return a;
}

/**
 * Hosts named in a JSON file: a capture manifest ({ entries: [{ url, finalUrl }] }) or an array of
 * records with `url` and/or `host` (gold.json, sampled.json).
 */
export function manifestHosts(json: string): Set<string> {
  const parsed = JSON.parse(json) as unknown;
  const records: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown }).entries)
      ? (parsed as { entries: unknown[] }).entries
      : [];
  const hosts = new Set<string>();
  for (const r of records) {
    if (!r || typeof r !== "object") continue;
    const rec = r as { url?: unknown; finalUrl?: unknown; host?: unknown };
    if (typeof rec.host === "string" && rec.host) hosts.add(rec.host.toLowerCase());
    for (const u of [rec.url, rec.finalUrl]) {
      if (typeof u !== "string" || !u) continue;
      try {
        hosts.add(new URL(u).hostname.toLowerCase());
      } catch {
        /* skip */
      }
    }
  }
  return hosts;
}

/** Union of manifestHosts over several files. A missing or unreadable file throws. */
export function loadExcludeHosts(paths: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const p of paths) for (const h of manifestHosts(fs.readFileSync(p, "utf8"))) out.add(h);
  return out;
}

async function main(): Promise<void> {
  const a = parseArgs(process.argv.slice(2));
  if (!a.ranked || !a.out) {
    process.stderr.write("usage: tsx bench/exp/sample.ts --ranked <csv> --out <dir> --seed 42 [--exclude <a.json,b.json,...>] [--exclude-manifest <manifest.json>] [--max-sites n] [--max-minutes n] [--concurrency n] [--delay-ms n]\n");
    process.exit(2);
  }
  const ranked = parseRanked(fs.readFileSync(a.ranked, "utf8"));
  const excludePaths = [a["exclude-manifest"], a.exclude]
    .filter((x): x is string => Boolean(x))
    .flatMap((x) => x.split(","))
    .map((x) => x.trim())
    .filter(Boolean);
  const excludeHosts = loadExcludeHosts(excludePaths);
  if (excludePaths.length) process.stderr.write(`sample: excluding ${excludeHosts.size} host(s) from ${excludePaths.length} file(s)\n`);
  const stats = await runSampler(
    {
      ranked,
      excludeHosts,
      outDir: path.resolve(a.out),
      seed: Number(a.seed ?? 42),
      quotas: QUOTAS,
      maxSites: Number(a["max-sites"] ?? 2500),
      maxMinutes: Number(a["max-minutes"] ?? 75),
      concurrency: Number(a.concurrency ?? 16),
      delayMs: Number(a["delay-ms"] ?? 1000),
    },
    { fetch: (u, i) => fetch(u, i) },
  );
  process.stderr.write(`sample: done (${stats.stopReason}); ${stats.sitesProbed} sites probed\n`);
  for (const [s, v] of Object.entries(stats.perStratum)) process.stderr.write(`  ${s}: ${v.got}/${v.quota}${v.shortfall ? ` (short ${v.shortfall})` : ""}\n`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  main().catch((e) => {
    process.stderr.write(`sample: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
