/**
 * Two independently built text views of a captured page, for the LLM labellers.
 *
 *  - view A: visible text of the rendered HTML (plain HTML when no render exists), as
 *    plain lines that keep heading / paragraph / list structure.
 *  - view B: title, meta description, JSON-LD / microdata values, then the plain HTML
 *    body text with nav/header/footer/aside lines tagged "[chrome]".
 *
 * Independent of packages/ (core's htmlToMarkdown etc. are the system under test).
 */
import { load, type CheerioAPI } from "cheerio";
import type { RawSnapshot } from "../live/corpus.js";

export const VIEW_MAX = 12_000;
const HEAD_MAX = 3_500;

interface N {
  type: string;
  name?: string;
  data?: string;
  children?: N[];
  attribs?: Record<string, string>;
}

const BLOCK = new Set(
  "address article aside blockquote body dd details div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section summary table tr td th caption ul br".split(" "),
);
const CHROME_TAGS = new Set(["nav", "header", "footer", "aside"]);
const CHROME_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary"]);
const DROP = "script, style, noscript, svg, template, iframe, head";

export function isChromeNode(n: N): boolean {
  return CHROME_TAGS.has(n.name ?? "") || CHROME_ROLES.has((n.attribs?.role ?? "").toLowerCase());
}

/** Plain text lines of a document body. With tagChrome, chrome lines start with "[chrome] ". */
export function visibleLines(html: string, tagChrome = false): string[] {
  const $ = load(html);
  $(DROP).remove();
  const root = ($("body").get(0) ?? $.root().get(0)) as unknown as N;
  const lines: string[] = [];
  let buf = "";
  let prefix = "";
  let bufChrome = false;
  const flush = (): void => {
    const t = buf.replace(/\s+/g, " ").trim();
    buf = "";
    if (!t) return;
    const line = `${tagChrome && bufChrome ? "[chrome] " : ""}${prefix}${t}`;
    prefix = "";
    if (lines[lines.length - 1] !== line) lines.push(line);
  };
  const walk = (n: N, chrome: boolean): void => {
    if (n.type === "text") {
      if (n.data && n.data.trim()) { buf += n.data; bufChrome = chrome; } else buf += " ";
      return;
    }
    if (n.type !== "tag" && n.type !== "root") return;
    if (n.attribs && ("hidden" in n.attribs)) return;
    const name = n.name ?? "";
    const isBlock = BLOCK.has(name);
    const c = chrome || isChromeNode(n);
    if (isBlock) {
      flush();
      if (/^h[1-6]$/.test(name)) prefix = "#".repeat(Number(name[1])) + " ";
      else if (name === "li") prefix = "- ";
    }
    for (const ch of n.children ?? []) walk(ch, c);
    if (isBlock) flush();
  };
  walk(root, false);
  flush();
  return lines;
}

function clip(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max);
}

/** JSON-LD objects with @graph and top-level arrays flattened. Bad JSON is ignored. */
export function extractJsonLd(html: string): Array<Record<string, unknown>> {
  const $ = load(html);
  const out: Array<Record<string, unknown>> = [];
  const flat = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(flat);
    else if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (Array.isArray(o["@graph"])) flat(o["@graph"]);
      else out.push(o);
    }
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    try { flat(JSON.parse($(el).text())); } catch { /* ignore */ }
  });
  return out;
}

function leafValues(v: unknown, key: string, out: string[], depth = 0): void {
  if (depth > 6 || out.length > 80) return;
  if (typeof v === "string" || typeof v === "number") {
    if (!key.startsWith("@") || key === "@type") out.push(`${key.replace(/^@/, "")}: ${String(v).replace(/\s+/g, " ").trim()}`);
  } else if (Array.isArray(v)) v.forEach((x) => leafValues(x, key, out, depth + 1));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) leafValues(x, k, out, depth + 1);
}

function microdataLines($: CheerioAPI): string[] {
  const out: string[] = [];
  $("[itemprop]").each((_, el) => {
    const e = $(el);
    const v = (e.attr("content") ?? e.attr("datetime") ?? e.text()).replace(/\s+/g, " ").trim();
    if (v && v.length < 300 && out.length < 40) out.push(`${e.attr("itemprop")}: ${v}`);
  });
  return out;
}

function header(status: number, finalUrl: string): string {
  return `HTTP status: ${status}\nFinal URL: ${finalUrl}\n---\n`;
}

export function buildViewA(raw: RawSnapshot, max = VIEW_MAX): string {
  const html = raw.rendered?.html || raw.html;
  const status = raw.rendered?.html ? raw.rendered.status ?? raw.status : raw.status;
  const url = raw.rendered?.html ? raw.rendered.finalUrl || raw.finalUrl : raw.finalUrl;
  return clip(header(status, url) + visibleLines(html, false).join("\n"), max);
}

export function buildViewB(raw: RawSnapshot, max = VIEW_MAX): string {
  const $ = load(raw.html);
  const title = $("title").first().text().replace(/\s+/g, " ").trim();
  const desc = ($('meta[name="description"]').attr("content") ?? $('meta[property="og:description"]').attr("content") ?? "").replace(/\s+/g, " ").trim();
  const head: string[] = [];
  if (title) head.push(`Title: ${title}`);
  if (desc) head.push(`Description: ${desc}`);
  const ld: string[] = [];
  for (const o of extractJsonLd(raw.html)) leafValues(o, "", ld);
  if (ld.length) head.push("Structured data:", ...ld.map((l) => l.replace(/^: /, "")));
  const md = microdataLines($);
  if (md.length) head.push("Microdata:", ...md);
  const headText = clip(head.join("\n"), HEAD_MAX);
  return clip(header(raw.status, raw.finalUrl) + headText + "\n---\n" + visibleLines(raw.html, true).join("\n"), max);
}
