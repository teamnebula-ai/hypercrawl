import * as cheerio from "cheerio";
import TurndownService from "turndown";
import { documentFromHtml } from "./documents/html.js";

// Structural noise that never carries primary content — stripped wherever it appears.
const NOISE = ["script", "style", "noscript", "iframe", "svg", "nav", "aside"];

// <header>/<footer> are PAGE chrome only at the top level. Per HTML5 they are ALSO valid
// as a content-sectioning element's OWN header/footer — an <article>'s <header> holds its
// title/byline, a <section>'s <footer> its metadata. Stripping them globally loses real
// content (e.g. every post title on a blog/news index that wraps its <h2> in
// <article><header> — exactly the listing pages a crawler wants). So remove them ONLY when
// they are not scoped to a content section (their nearest such ancestor is <body>).
const CONTEXTUAL_CHROME = ["header", "footer"];
const CONTENT_SECTION = "article, section, main";

export function htmlToMarkdown(html: string): string {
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
  // Do NOT delete <form>: JSF/PrimeFaces (OregonBuys) and PeopleSoft (Cal eProcure)
  // portals wrap their entire results table in a single <form>, so removing it drops
  // all content. Unwrap instead — keep the children, discard only the wrapper element.
  $("form").each((_, el) => {
    $(el).replaceWith($(el).contents());
  });
  const body =
    collectTopLevel($, "main") ?? collectTopLevel($, "article") ?? $("body").html() ?? $.root().html() ?? "";
  const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
  return td.turndown(body).trim();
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
