import * as cheerio from "cheerio";
import TurndownService from "turndown";
import { documentFromHtml } from "./documents/html.js";

// Structural noise that never carries primary content — stripped wherever it appears.
const NOISE = ["script", "style", "noscript", "iframe", "svg", "nav", "aside"];

// ARIA landmarks that mark page chrome even when a site builds it from <div>s (Sphinx's
// `div.related[role=navigation]` / `.sphinxsidebar`, many docs themes). Without a <main> the
// fallback is the whole <body>, so these would otherwise ship as the top of the "article".
const CHROME_LANDMARKS = '[role="navigation"], [role="complementary"], [role="banner"], [role="contentinfo"]';

// <header>/<footer> are PAGE chrome only at the top level. Per HTML5 they are ALSO valid
// as a content-sectioning element's OWN header/footer — an <article>'s <header> holds its
// title/byline, a <section>'s <footer> its metadata. Stripping them globally loses real
// content (e.g. every post title on a blog/news index that wraps its <h2> in
// <article><header> — exactly the listing pages a crawler wants). So remove them ONLY when
// they are not scoped to a content section (their nearest such ancestor is <body>).
const CONTEXTUAL_CHROME = ["header", "footer"];
const CONTENT_SECTION = "article, section, main";

// The crawl path converts one fetched document up to three times (acceptance check, body check,
// result). The conversion is a pure function of the HTML, so the last few results are kept.
const RECENT_MAX = 6;
const recent = new Map<string, string>();
let cacheHits = 0;
let cacheMisses = 0;

/** Hit/miss counts and size of the recent-conversion memory (diagnostics, tests). */
export function markdownCacheStats(): { hits: number; misses: number; size: number } {
  return { hits: cacheHits, misses: cacheMisses, size: recent.size };
}

export function htmlToMarkdown(html: string): string {
  const hit = recent.get(html);
  if (hit !== undefined) {
    cacheHits++;
    return hit;
  }
  cacheMisses++;
  const md = convertHtmlToMarkdown(html);
  recent.set(html, md);
  while (recent.size > RECENT_MAX) recent.delete(recent.keys().next().value!);
  return md;
}

function convertHtmlToMarkdown(html: string): string {
  // A fetched PDF/Office document carries its own markdown (tables, page markers).
  const doc = documentFromHtml(html);
  if (doc) return doc.markdown;
  const $ = cheerio.load(html);
  for (const sel of NOISE) $(sel).remove();
  // Drop <header>/<footer> only when they are page-level chrome, keeping a content
  // section's own header/footer (closest() tests self + ancestors, so a bare page-level
  // header — not inside article/section/main — matches nothing and is removed).
  for (const sel of CONTEXTUAL_CHROME) {
    $(sel)
      .filter((_, el) => $(el).closest(CONTENT_SECTION).length === 0)
      .remove();
  }
  for (const el of $(CHROME_LANDMARKS).toArray()) $(el).remove();
  dropHeadingPermalinks($);
  normaliseCodeBlocks($);
  // Do NOT delete <form>: JSF/PrimeFaces (OregonBuys) and PeopleSoft (Cal eProcure)
  // portals wrap their entire results table in a single <form>, so removing it drops
  // all content. Unwrap instead — keep the children, discard only the wrapper element.
  $("form").each((_, el) => {
    $(el).replaceWith($(el).contents());
  });
  const main = collectTopLevel($, "main");
  const body =
    (main !== null ? main + outsideMainProse($) : null) ??
    collectTopLevel($, '[role="main"]') ??
    collectTopLevel($, "article") ?? $("body").html() ?? $.root().html() ?? "";
  return makeTurndown().turndown(body).trim();
}

/**
 * Turndown with the docs-page fixes: text is NOT backslash-escaped (the output is read by people
 * and models, never re-rendered, and `snake\_case`, `5\. Title`, `x\*\*2` break both reading and
 * exact matching), and data tables become pipe tables instead of a run of cell text.
 */
function makeTurndown(): TurndownService {
  const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
  td.escape = (s: string) => s;
  td.addRule("dataTable", {
    filter: (node) => node.nodeName === "TABLE" && isDataTable(node as unknown as DomEl),
    replacement: (_content, node) => pipeTable(td, node as unknown as DomEl),
  });
  return td;
}

interface DomEl {
  nodeName: string;
  innerHTML: string;
  textContent: string | null;
  querySelectorAll(sel: string): ArrayLike<DomEl>;
  querySelector(sel: string): DomEl | null | undefined;
}

function rowsOf(table: DomEl): DomEl[] {
  return Array.from(table.querySelectorAll("tr"));
}

function cellsOf(row: DomEl): DomEl[] {
  return Array.from(row.querySelectorAll("th, td"));
}

/** A real grid: >= 2 rows, >= 2 columns, no nested table, no code blocks inside cells. */
function isDataTable(table: DomEl): boolean {
  if (table.querySelector("table table") || table.querySelector("td pre, th pre")) return false;
  const rows = rowsOf(table);
  if (rows.length < 2) return false;
  return Math.max(...rows.map((r) => cellsOf(r).length)) >= 2;
}

function pipeTable(td: TurndownService, table: DomEl): string {
  const rows = rowsOf(table).map((r) =>
    cellsOf(r).map((c) =>
      td
        .turndown(c.innerHTML)
        .replace(/\s*\n+\s*/g, " ")
        .replace(/\|/g, "\\|")
        .trim(),
    ),
  );
  const cols = Math.max(...rows.map((r) => r.length));
  const line = (r: string[]) => `| ${Array.from({ length: cols }, (_, i) => r[i] ?? "").join(" | ")} |`;
  const [head, ...body] = rows;
  const caption = table.querySelector("caption")?.textContent?.replace(/\s+/g, " ").trim();
  return `\n\n${caption ? `**${caption}**\n\n` : ""}${[line(head!), line(Array<string>(cols).fill("---")), ...body.map(line)].join("\n")}\n\n`;
}

// Permalink glyphs and empty anchors that docs generators append to headings
// (`<h1>Title<a class="headerlink" href="#title">¶</a></h1>`). They split or pollute the
// heading text: `# Title[¶](#title "Link to this heading")`.
const PERMALINK_CLASS = /(^|[\s_-])(headerlink|anchor|permalink|hash-link|heading-link|header-anchor)([\s_-]|$)/i;
function dropHeadingPermalinks($: cheerio.CheerioAPI): void {
  $("h1, h2, h3, h4, h5, h6")
    .find("a")
    .each((_, a) => {
      const text = $(a).text().trim();
      const hasWord = /[\p{L}\p{N}]/u.test(text);
      if (!hasWord || (PERMALINK_CLASS.test($(a).attr("class") ?? "") && text.length <= 2)) $(a).remove();
    });
}

const CODE_LANG = /(?:^|[\s_-])(?:language|lang|highlight|brush:?)[-_:]([a-z0-9+#]+)/i;
const NO_LANG = new Set(["default", "none", "text", "plain", "plaintext", "notranslate"]);

/**
 * Make every <pre> a `<pre><code class="language-x">verbatim text</code></pre>` so Turndown emits a
 * fenced block. Bare <pre> (Sphinx, godoc, man-page and many hand-written docs) used to fall through
 * to paragraph handling: symbols escaped, highlight spans kept, copy buttons and line numbers inlined.
 */
function normaliseCodeBlocks($: cheerio.CheerioAPI): void {
  $("pre").each((_, pre) => {
    const $pre = $(pre);
    const hints = [
      $pre.find("code").first().attr("class"),
      $pre.attr("class"),
      ...$pre.parents().slice(0, 3).toArray().map((p) => $(p).attr("class")),
    ];
    let lang = "";
    for (const h of hints) {
      const m = h ? CODE_LANG.exec(h) : null;
      if (m && !NO_LANG.has(m[1]!.toLowerCase())) {
        lang = m[1]!;
        break;
      }
    }
    // Copy buttons next to / inside the block, and line-number gutters.
    $pre.siblings("button, .copy-button, .copybtn").remove();
    $pre.find("button, .linenos, .linenodiv, .line-numbers-rows, .line-number, .lineno, [data-line-number]").remove();
    $pre.find("br").replaceWith("\n");
    const text = $pre.text().replace(/\n+$/, "");
    const code = $("<code></code>").text(text);
    if (lang) code.attr("class", `language-${lang}`);
    $pre.replaceWith($("<pre></pre>").append(code));
  });
}

/**
 * Serialize EVERY top-level element matching `selector`, joined as one HTML string.
 * cheerio's `$(sel).html()` only returns the FIRST match's inner HTML, so a listing
 * page that repeats `<article>` (or, rarely, `<main>`) with no single wrapper would
 * lose all but the first region. We keep only outermost matches — an element nested
 * inside another match is already contained in that parent's serialization, so
 * including it again would duplicate content. Returns null when nothing matches.
 *
 * Also skips contentless shells: Sitecore (and similar CMS) pages ship an empty
 * `<main class="main component-view">` while the readable copy lives as siblings
 * under `<body>`. Preferring that empty main dropped lincoln `/en/company` to
 * EMPTY despite a 280KB body with real company text (#230).
 */
/** Prose text a section must hold (inside its <p> elements) to count as content outside <main>. */
const OUTSIDE_MAIN_MIN_PROSE = 150;
/** ...and at least one real paragraph this long (a run of short blurbs is marketing, not content). */
const OUTSIDE_MAIN_MIN_PARAGRAPH = 100;
/** id/class words of storefront and site chrome that can hold paragraphs but never the page's content. */
const OUTSIDE_MAIN_CHROME = /\b(cart|drawer|modal|popup|newsletter|subscribe|recommend\w*|related|upsell|cross-?sell|cookie|promo\w*|comments?|comment-\w+)\b/i;

/**
 * Prose sections a page keeps OUTSIDE its <main> (a product description below a gallery <main>,
 * as some storefront themes do). Only top-level <section>/<article> elements that neither sit in
 * nor contain a <main>, with at least OUTSIDE_MAIN_MIN_PROSE characters of paragraph text including
 * one paragraph of OUTSIDE_MAIN_MIN_PARAGRAPH, and no cart/drawer/newsletter/recommendation/comments hint in
 * their own or a wrapper's id or class, in document order. Promo strips and link lists hold no such prose and stay out.
 */
function outsideMainProse($: cheerio.CheerioAPI): string {
  const mains = $("main").toArray();
  const cands = $("section, article")
    .toArray()
    .filter((el) => !mains.some((m) => cheerio.contains(m, el) || cheerio.contains(el, m)));
  const top = cands.filter((el) => !cands.some((o) => o !== el && cheerio.contains(o, el)));
  const kept = top.filter((el) => {
    const hint = [el, ...$(el).parents().toArray()]
      .map((e) => `${$(e).attr("id") ?? ""} ${$(e).attr("class") ?? ""}`)
      .join(" ");
    if (OUTSIDE_MAIN_CHROME.test(hint)) return false;
    const paras = $(el).find("p").toArray().map((p) => $(p).text().replace(/\s+/g, " ").trim().length);
    const total = paras.reduce((a, n) => a + n, 0);
    return total >= OUTSIDE_MAIN_MIN_PROSE && paras.some((n) => n >= OUTSIDE_MAIN_MIN_PARAGRAPH);
  });
  return kept.map((el) => "\n" + $.html(el)).join("");
}

function collectTopLevel($: cheerio.CheerioAPI, selector: string): string | null {
  const els = $(selector).toArray();
  if (els.length === 0) return null;
  const top = els.filter((el) => !els.some((other) => other !== el && cheerio.contains(other, el)));
  const withText = top.filter(
    (el) => $(el).text().replace(/\s+/g, " ").trim().length >= 40,
  );
  if (withText.length === 0) return null;
  return withText.map((el) => $.html(el)).join("\n");
}
