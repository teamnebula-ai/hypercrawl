import { z } from "zod";
import { htmlToMarkdown, looksBlocked } from "@hypercrawl/core";
import { fetchPublicText } from "./public-fetch.js";
import { classifyCrawlBody } from "./site-tools.js";

export const publicCrawlInput = z.object({ url: z.string().url().max(2048) }).strict();

/** Shared MCP/REST read path; never call the session-aware browser or its recovery providers. */
export async function readPublicMarkdown(url: string): Promise<string> {
  const input = publicCrawlInput.parse({ url });
  const html = await fetchPublicText(input.url);
  const invalid = classifyCrawlBody(html);
  if (invalid) throw new Error(`Public crawl ${invalid.code}: ${invalid.error}`);
  if (looksBlocked(html)) throw new Error("Public crawl BLOCKED: upstream did not return readable page content");
  return htmlToMarkdown(html);
}
