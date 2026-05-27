import * as cheerio from "cheerio";
import TurndownService from "turndown";

const NOISE = ["script", "style", "noscript", "iframe", "svg", "nav", "footer", "header", "form", "aside"];

export function htmlToMarkdown(html: string): string {
  const $ = cheerio.load(html);
  for (const sel of NOISE) $(sel).remove();
  const body = $("main").html() ?? $("article").html() ?? $("body").html() ?? $.root().html() ?? "";
  const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
  return td.turndown(body).trim();
}
