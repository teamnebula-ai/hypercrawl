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
  const body = $("main").html() ?? $("article").html() ?? $("body").html() ?? $.root().html() ?? "";
  const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
  return td.turndown(body).trim();
}
