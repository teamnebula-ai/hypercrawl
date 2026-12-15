/**
 * cheerio, loaded on first use.
 *
 * cheerio pulls in ~100 modules (parse5, htmlparser2, css-select, undici, ...). Many
 * processes import core without parsing any HTML before their first real request (the MCP
 * server answering initialize and tools/list), so core's HTML code imports cheerio from
 * here instead of directly: the same `load` and `contains` (and the types), with the module
 * required the first time one of them runs.
 */
import { createRequire } from "node:module";
import type * as Cheerio from "cheerio";

export type { CheerioAPI, CheerioOptions, Cheerio } from "cheerio";

let mod: typeof Cheerio | undefined;

function cheerio(): typeof Cheerio {
  // The literal require() keeps a bundled (CommonJS) build bundling cheerio; the ESM
  // sources have no require and resolve it from this file instead.
  mod ??= (typeof require === "function" ? require("cheerio") : createRequire(import.meta.url)("cheerio")) as typeof Cheerio;
  return mod;
}

export const load: typeof Cheerio.load = ((...args: Parameters<typeof Cheerio.load>) => cheerio().load(...args)) as typeof Cheerio.load;

export const contains: typeof Cheerio.contains = (container, contained) => cheerio().contains(container, contained);
