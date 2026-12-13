/**
 * Gold-label assistant for the blind corpus. It PROPOSES labels from each captured
 * page using only the page itself (status, title, visible text, JSON-LD, inline
 * JSON, microdata) and simple, documented rules that are independent of
 * HyperCrawl's detection/extraction code (nothing here imports it). A human then
 * reviews the proposals (`--review`) and records corrections in
 * bench/corpus/label-overrides.json; `--write` writes proposals + overrides into
 * the manifest once, with the derivation of every label.
 *
 *   npx tsx bench/live/label.ts --review /path/review.tsv   table for manual review (stays out of git)
 *   npx tsx bench/live/label.ts --write [--relabel]         write gold into manifest.json
 *
 * Labels are written ONCE (existing gold is kept unless --relabel) and are never
 * used to tune the product: this is a blind set.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { load, type CheerioAPI } from "cheerio";
import { corpusDir, loadManifest, loadRaw, saveManifest, type CorpusEntry, type GoldLabels, type RawSnapshot } from "./corpus.js";
import { normValue, numericValue } from "./match.js";

export interface Override {
  blocked?: boolean;
  blockKind?: string;
  renderedBlocked?: boolean;
  /** Why the proposal was overridden (goes into the derivation). */
  note: string;
  dataIntent?: { needle: string; expectSuccess: boolean } | null;
  extraction?: Record<string, string> | null;
}

const TITLE_BLOCK =
  /just a moment|attention required|access denied|access to this page has been denied|are you a (robot|human)|robot or human|verify(ing)? (that )?you are (a )?human|pardon our interruption|request (was )?blocked|security check|unusual traffic|captcha|forbidden|too many requests|you have been blocked|checking your browser|human verification|bot detection|not available in your (country|region)/i;
const CHALLENGE_MARKER =
  /cdn-cgi\/challenge-platform|_cf_chl_opt|challenges\.cloudflare\.com|captcha-delivery\.com|px-captcha|_Incapsula_Resource|awswaf|aws-waf-token|sec-if-cpt|kpsdk|hcaptcha\.com\/1\/api|g-recaptcha"/i;
const CHROME_HEADING =
  /^(contents|table of contents|inhaltsverzeichnis|topics|in this article|navigation menu|search|home|details|related( topics)?|most popular|your (cart|bag)( is (currently )?empty)?|added to cart|close main navigation|apply for this job|available locations|on social|saved articles|get email offers|no results|keyboard shortcuts|download documentation|menu|share|comments?|newsletter|sign up|log in|voluntary self-identification|recommended for you|join the [\w ]+|washing instructions|repair or replace guarantee|download for free|more on this story|latest in [\w &]+|you might also like|product description|overview|page version status)$/i;
const BLOCK_STATUS = new Set([401, 403, 405, 407, 429, 503, 999]);

export interface PageFacts {
  title: string;
  text: string;
  h1: string;
  h2: string;
  ld: Array<Record<string, unknown>>;
  inlineJson: string;
  microdata: string;
  marker: string | null;
}

export function pageFacts(html: string): PageFacts {
  const $ = load(html);
  const ld: Array<Record<string, unknown>> = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const flat = (v: unknown): void => {
        if (Array.isArray(v)) v.forEach(flat);
        else if (v && typeof v === "object") {
          const o = v as Record<string, unknown>;
          if (Array.isArray(o["@graph"])) flat(o["@graph"]);
          if (o["@type"]) ld.push(o);
        }
      };
      flat(JSON.parse($(el).text()));
    } catch { /* malformed JSON-LD is ignored */ }
  });
  let inlineJson = "";
  $("script").each((_, el) => {
    const type = ($(el).attr("type") ?? "").toLowerCase();
    const body = $(el).text();
    if (type === "application/ld+json") return;
    if (type.includes("json") || /^\s*(window\.)?[\w$.[\]"']+\s*=\s*[{[]/.test(body) || /__NEXT_DATA__|__next_f\.push|__NUXT__|__APOLLO_STATE__|__INITIAL_STATE__|__PRELOADED_STATE__|__remixContext/.test(body)) {
      inlineJson += "\n" + body;
    }
  });
  const micro: string[] = [];
  $("[itemprop]").each((_, el) => { micro.push($(el).attr("content") ?? $(el).text()); });
  const title = $("title").first().text().replace(/\s+/g, " ").trim();
  $("script,style,noscript,template,svg").remove();
  const text = $("body").text().replace(/\s+/g, " ").trim();
  // Headings: prefer the main content region, skip site chrome (nav/header/footer/aside,
  // visually-hidden helpers) and boilerplate labels such as "Contents" or "Your cart".
  $("nav,aside,[role=navigation],[role=banner],[role=contentinfo],[hidden],[aria-hidden=true],.sr-only,.visually-hidden,.screen-reader-text").remove();
  $("header,footer").filter((_, el) => $(el).parents("main,article,[role=main]").length === 0).remove();
  const scope = $("main,article,[role=main]").first();
  const root = scope.length ? scope : $("body");
  const heading = (sel: string): string => {
    for (const el of root.find(sel).toArray()) {
      const t = $(el).text().replace(/\s+/g, " ").replace(/[\s¶#↑\u200b]+$/u, "").trim();
      if (t.length >= 4 && !CHROME_HEADING.test(t)) return t;
    }
    return "";
  };
  const h1 = heading("h1");
  const h2 = heading("h2");
  const m = html.match(CHALLENGE_MARKER);
  return { title, text, h1, h2, ld, inlineJson, microdata: micro.join("\n"), marker: m ? m[0] : null };
}

function decodeJsonish(s: string): string {
  return s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))).replace(/\\\//g, "/").replace(/\\"/g, '"');
}

/** Where (if anywhere) `needle` occurs in the page's machine-readable data. */
export function structuredLocation(f: PageFacts, needle: string): string | null {
  const n = normValue(needle);
  if (normValue(JSON.stringify(f.ld)).includes(n) || normValue(decodeJsonish(JSON.stringify(f.ld))).includes(n)) return "JSON-LD";
  if (f.inlineJson && normValue(decodeJsonish(f.inlineJson)).includes(n)) return "inline JSON";
  if (f.microdata && normValue(f.microdata).includes(n)) return "microdata";
  return null;
}

function visible(f: PageFacts, value: string): boolean {
  return normValue(f.text).includes(normValue(value));
}

function visibleNumber(f: PageFacts, value: string): boolean {
  const n = numericValue(value);
  if (n === undefined || n <= 0) return false;
  const forms = new Set([String(n), n.toFixed(2), n.toLocaleString("en-US"), n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })]);
  const text = f.text.replace(/\s+/g, " ");
  // The number must sit next to a currency sign or code, so "5" in "5 colours" does not count.
  for (const form of forms) if (new RegExp(`(?:[$£€¥]|USD|EUR|GBP|CAD|AUD)\\s?${form.replace(/[.,]/g, "\\$&")}(?![\\d])`).test(text)) return true;
  return false;
}

/** Needles must be specific enough that matching them means something (no "Home", "Models"). */
const okNeedle = (s: string | undefined): s is string => Boolean(s && s.length >= 12 && s.length <= 120 && /\s/.test(s) && !/homepage$/i.test(s));

const types = (o: Record<string, unknown>): string[] => ([] as unknown[]).concat(o["@type"]).map(String);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim() : undefined);
const first = (v: unknown): unknown => (Array.isArray(v) ? v[0] : v);
const nameOf = (v: unknown): string | undefined => str(v) ?? str((first(v) as Record<string, unknown> | undefined)?.name);

const ARTICLE_TYPES = ["NewsArticle", "Article", "BlogPosting", "ReportageNewsArticle", "TechArticle", "AnalysisNewsArticle", "LiveBlogPosting"];
const APP_TYPES = ["SoftwareApplication", "MobileApplication", "VideoGame", "WebApplication"];

interface Proposal { gold: Omit<GoldLabels, "labelledHash">; flags: string }

export function propose(e: CorpusEntry, raw: RawSnapshot): Proposal {
  const f = pageFacts(raw.html);
  const reasons: string[] = [];
  if (BLOCK_STATUS.has(raw.status)) reasons.push(`HTTP ${raw.status}`);
  if (TITLE_BLOCK.test(f.title)) reasons.push(`title "${f.title.slice(0, 60)}"`);
  if (f.marker && f.text.length < 1500) reasons.push(`challenge marker ${f.marker} with ${f.text.length} chars of text`);
  const blocked = reasons.length > 0;
  const gold: Proposal["gold"] = {
    blocked,
    blockedDerivation: blocked
      ? `rule: ${reasons.join("; ")}`
      : `rule: HTTP ${raw.status}, no block title, ${f.marker ? `marker ${f.marker} but ${f.text.length} chars of content` : "no challenge marker"}`,
  };
  if (blocked) gold.blockKind = raw.status === 429 ? "rate-limit" : f.marker ? `challenge:${f.marker}` : `http-${raw.status}`;
  if (raw.rendered) {
    const rf = pageFacts(raw.rendered.html);
    const rs = raw.rendered.status ?? 200;
    gold.renderedBlocked = BLOCK_STATUS.has(rs) || TITLE_BLOCK.test(rf.title) || Boolean(rf.marker && rf.text.length < 1500);
  }
  if (blocked) return { gold, flags: flagsOf(f) };

  // ---- data intent: a needle that is visible on the page
  let needle: string | undefined;
  let needleSrc = "";
  for (const o of f.ld) {
    const t = types(o);
    const cand =
      t.some((x) => x === "Product" || x === "Book" || APP_TYPES.includes(x)) ? str(o.name)
      : t.some((x) => ARTICLE_TYPES.includes(x)) ? str(o.headline) ?? str(o.name)
      : t.includes("JobPosting") ? str(o.title)
      : undefined;
    if (cand && okNeedle(cand) && visible(f, cand)) { needle = cand; needleSrc = `JSON-LD ${t.join("/")} name/headline/title, visible on the page`; break; }
  }
  if (!needle && okNeedle(f.h1)) { needle = f.h1; needleSrc = "first main-content <h1> text (visible)"; }
  if (!needle) {
    const t = f.title.split(/\s+(?:@|\||–|—|-|·|•)\s+/)[0]?.trim() ?? "";
    if (okNeedle(t)) { needle = t; needleSrc = "page <title> (before the site-name separator); the server HTML has no usable visible heading"; }
  }
  if (needle) {
    const where = structuredLocation(f, needle);
    gold.dataIntent = {
      needle,
      expectSuccess: where !== null,
      derivation: `${needleSrc}; ${where ? `present in the page's ${where}, so the structured-data rung should succeed` : "absent from JSON-LD, inline JSON and microdata, so the structured-data rung should NOT claim success"}`,
    };
  }

  // ---- extraction: 2-4 short fields, each visible on the page
  const fields: Record<string, string> = {};
  let exSrc = "";
  for (const o of f.ld) {
    const t = types(o);
    const put = (k: string, v: string | undefined, numeric = false): void => {
      if (!v || v.length > 120 || fields[k]) return;
      if (numeric ? visibleNumber(f, v) : visible(f, v)) fields[k] = v;
    };
    if (t.includes("Product") || t.includes("Book")) {
      put("name", str(o.name));
      const offer = first(o.offers) as Record<string, unknown> | undefined;
      const price = offer ? str(String(offer.price ?? offer.lowPrice ?? "")) : undefined;
      put("price", price, true);
      put("brand", nameOf(o.brand));
      put("author", nameOf(o.author));
      exSrc = `JSON-LD ${t.join("/")} (name, offers.price, brand/author), each value checked visible on the page`;
    } else if (t.some((x) => ARTICLE_TYPES.includes(x))) {
      put("headline", str(o.headline));
      put("author", nameOf(o.author));
      put("section", str(o.articleSection));
      exSrc = `JSON-LD ${t.join("/")} (headline, author.name, articleSection), each value checked visible on the page`;
    } else if (t.includes("JobPosting")) {
      put("title", str(o.title));
      put("company", nameOf(o.hiringOrganization));
      const loc = first(o.jobLocation) as Record<string, unknown> | undefined;
      put("location", str((loc?.address as Record<string, unknown> | undefined)?.addressLocality));
      exSrc = "JSON-LD JobPosting (title, hiringOrganization.name, jobLocation.address.addressLocality), each value checked visible on the page";
    } else if (t.some((x) => APP_TYPES.includes(x))) {
      put("name", str(o.name));
      put("author", nameOf(o.author) ?? nameOf(o.publisher));
      exSrc = `JSON-LD ${t.join("/")} (name, author/publisher), each value checked visible on the page`;
    }
    if (Object.keys(fields).length >= 2) break;
    for (const k of Object.keys(fields)) delete fields[k];
  }
  if (Object.keys(fields).length < 2 && f.h1 && f.h2 && f.h1 !== f.h2 && f.h1.length <= 120 && f.h2.length >= 8 && f.h2.length <= 120) {
    for (const k of Object.keys(fields)) delete fields[k];
    fields.heading = f.h1;
    fields.firstSubheading = f.h2;
    exSrc = "DOM: first <h1> and first <h2> of the main content region (site chrome and boilerplate headings excluded)";
  }
  if (Object.keys(fields).length >= 2) gold.extraction = { fields: { ...fields }, derivation: exSrc };
  return { gold, flags: flagsOf(f) };
}

function flagsOf(f: PageFacts): string {
  return [`text=${f.text.length}`, f.marker ? `marker=${f.marker}` : "", `ld=${f.ld.length}`, f.inlineJson ? "inlineJson" : ""].filter(Boolean).join(" ");
}

export function overridesPath(): string {
  return path.join(corpusDir(), "label-overrides.json");
}

export function applyOverride(p: Proposal["gold"], o: Override | undefined): Proposal["gold"] {
  if (!o) return p;
  const g = { ...p };
  if (o.blocked !== undefined && o.blocked !== p.blocked) {
    g.blocked = o.blocked;
    g.blockedDerivation = `manual review (overrides rule proposal "${p.blockedDerivation}"): ${o.note}`;
    if (!o.blocked) delete g.blockKind;
  } else if (o.note && o.blocked !== undefined) {
    g.blockedDerivation = `${p.blockedDerivation}; manual review confirmed: ${o.note}`;
  }
  if (o.blockKind) g.blockKind = o.blockKind;
  if (o.renderedBlocked !== undefined) g.renderedBlocked = o.renderedBlocked;
  if (g.blocked) { delete g.dataIntent; delete g.extraction; }
  if (o.dataIntent === null) delete g.dataIntent;
  else if (o.dataIntent) g.dataIntent = { ...o.dataIntent, derivation: `manual: ${o.note}` };
  if (o.extraction === null) delete g.extraction;
  else if (o.extraction) g.extraction = { fields: o.extraction, derivation: `manual: ${o.note}` };
  return g;
}

function main(): void {
  const argv = process.argv.slice(2);
  const manifest = loadManifest();
  if (!manifest) throw new Error("no manifest; run npm run bench:capture first");
  const overrides: Record<string, Override> = fs.existsSync(overridesPath()) ? JSON.parse(fs.readFileSync(overridesPath(), "utf8")) : {};
  const reviewIdx = argv.indexOf("--review");
  const write = argv.includes("--write");
  const relabel = argv.includes("--relabel");
  const rows: string[] = ["id\tstatus\tbytes\tproposedBlocked\trenderedBlocked\tflags\ttitle\ttext\tneedle\texpect\textraction"];
  let written = 0;
  for (const e of manifest.entries) {
    const raw = loadRaw(e.id);
    if (!raw) continue;
    const p = propose(e, raw);
    const g = applyOverride(p.gold, overrides[e.id]);
    if (reviewIdx >= 0) {
      const f = pageFacts(raw.html);
      rows.push([e.id, raw.status, e.bytes, g.blocked ? `BLOCKED(${g.blockKind ?? ""})` : "ok", g.renderedBlocked ?? "", p.flags, f.title.slice(0, 80), f.text.slice(0, 160), g.dataIntent?.needle ?? "", g.dataIntent?.expectSuccess ?? "", g.extraction ? JSON.stringify(g.extraction.fields) : ""].map((x) => String(x).replace(/[\t\n]/g, " ")).join("\t"));
    }
    if (write && (relabel || !e.gold)) {
      e.gold = { ...g, labelledHash: e.contentHash };
      written++;
    }
  }
  if (reviewIdx >= 0) fs.writeFileSync(path.resolve(argv[reviewIdx + 1] ?? "review.tsv"), rows.join("\n") + "\n");
  if (write) {
    saveManifest(manifest);
    process.stderr.write(`label: wrote gold for ${written} entr${written === 1 ? "y" : "ies"}\n`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) main();
