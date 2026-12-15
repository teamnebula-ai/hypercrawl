/**
 * Repeat-visit benchmark: find same-pattern sibling URLs for a site from its own sitemap.
 * Polite and small: robots.txt is read first and honoured, at most MAX_REQUESTS requests per site,
 * nothing is stored but the URL strings. `fetchText` is injected (tests use fakes).
 */
import { parseRobots, parseSitemap, pathTemplateOf } from "@hypercrawl/core";

export const DISCOVER_UA = "HyperCrawlBench-Revisit/1.0 (benchmark; honours robots.txt)";
const MAX_REQUESTS = 8;

const bare = (h: string): string => h.toLowerCase().replace(/^www\./, "");

/** Same host (www. ignored) and same path template, minus known URLs. Order of input is kept. */
export function pickSiblings(urls: string[], host: string, template: string, known: string[], want: number): string[] {
  const seen = new Set(known);
  const out: string[] = [];
  for (const u of urls) {
    if (out.length >= want) break;
    let p: URL;
    try {
      p = new URL(u);
    } catch {
      continue;
    }
    if (bare(p.hostname) !== bare(host) || pathTemplateOf(p.pathname) !== template || seen.has(u)) continue;
    seen.add(u);
    out.push(u);
  }
  return out;
}

export interface DiscoverDeps {
  /** GET a URL as text; null on any failure or non-200. */
  fetchText: (url: string) => Promise<string | null>;
}

export async function discoverSiblings(
  q: { host: string; template: string; known: string[]; want: number },
  deps: DiscoverDeps,
): Promise<string[]> {
  const origin = `https://${q.host}`;
  let budget = MAX_REQUESTS;
  const get = async (u: string): Promise<string | null> => {
    if (budget <= 0) return null;
    budget--;
    try {
      return await deps.fetchText(u);
    } catch {
      return null;
    }
  };
  const robots = await get(`${origin}/robots.txt`);
  const allowed = robots ? parseRobots(robots, DISCOVER_UA) : () => true;
  if (!allowed("/")) return [];
  const listed = robots ? [...robots.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1]!) : [];
  const queue = (listed.length ? listed : [`${origin}/sitemap.xml`]).filter((u) => !/\.gz$/i.test(u)).slice(0, 2);
  const out: string[] = [];
  const guard = (u: string): boolean => {
    try {
      const p = new URL(u);
      return allowed(p.pathname + p.search);
    } catch {
      return false;
    }
  };
  while (queue.length > 0 && out.length < q.want) {
    const xml = await get(queue.shift()!);
    if (!xml) continue;
    const { urls, sitemaps } = parseSitemap(xml);
    out.push(...pickSiblings(urls.filter(guard), q.host, q.template, [...q.known, ...out], q.want - out.length));
    for (const s of sitemaps) if (!/\.gz$/i.test(s) && queue.length < 6) queue.push(s);
  }
  return out;
}

/** Real network fetch for the CLI: honest UA, 15 s timeout, 4 MB cap. */
export async function fetchTextReal(url: string): Promise<string | null> {
  try {
    const r = await fetch(url, { headers: { "user-agent": DISCOVER_UA }, signal: AbortSignal.timeout(15_000), redirect: "follow" });
    if (!r.ok) return null;
    return (await r.text()).slice(0, 4_000_000);
  } catch {
    return null;
  }
}
