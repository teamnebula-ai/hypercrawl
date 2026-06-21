import * as cheerio from "cheerio";
import TurndownService from "turndown";

const NOISE = ["script", "style", "noscript", "iframe", "svg", "nav", "footer", "header", "aside"];

export function htmlToMarkdown(html: string): string {
  const $ = cheerio.load(html);
  for (const sel of NOISE) $(sel).remove();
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
 */
function collectTopLevel($: cheerio.CheerioAPI, selector: string): string | null {
  const els = $(selector).toArray();
  if (els.length === 0) return null;
  const top = els.filter((el) => !els.some((other) => other !== el && cheerio.contains(other, el)));
  return top.map((el) => $.html(el)).join("\n");
}
