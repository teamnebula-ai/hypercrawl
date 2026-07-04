import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { parseSitemap, extractLinks, traverse, htmlToMarkdown, type TraverseDeps } from "@hypercrawl/core";

/** Narrow slice of ServerDeps the site tools need (keeps this module decoupled). */
export interface SiteToolDeps {
  fetchHtml: (url: string, opts?: { backend?: "playwright" | "puppeteer"; headless?: boolean }) => Promise<string>;
  registry: { recordRequest: (tenantId: string, host: string, status: string) => Promise<unknown> };
  tenantId: string;
}

/** Shared input schema: a seed URL plus scope + bound + browser knobs. */
const scopeShape = {
  url: z.string().url(),
  maxPages: z.number().int().positive().optional(),
  maxDepth: z.number().int().min(0).optional(),
  sameOrigin: z.boolean().optional(),
  includePaths: z.array(z.string()).optional(),
  excludePaths: z.array(z.string()).optional(),
  backend: z.enum(["playwright", "puppeteer"]).optional(),
  headless: z.boolean().optional(),
};

interface ScopeArgs {
  url: string;
  maxPages?: number;
  maxDepth?: number;
  sameOrigin?: boolean;
  includePaths?: string[];
  excludePaths?: string[];
  backend?: "playwright" | "puppeteer";
  headless?: boolean;
}

function fetchOptsOf(a: ScopeArgs): { backend?: "playwright" | "puppeteer"; headless?: boolean } {
  return {
    ...(a.backend ? { backend: a.backend } : {}),
    ...(a.headless !== undefined ? { headless: a.headless } : {}),
  };
}

/** Build traverse() deps from the injected fetch, applying link scope + sitemap seeding. */
function traverseDeps(deps: SiteToolDeps, a: ScopeArgs): TraverseDeps {
  const fetchOpts = fetchOptsOf(a);
  const scope = {
    ...(a.sameOrigin !== undefined ? { sameOrigin: a.sameOrigin } : {}),
    ...(a.includePaths ? { includePaths: a.includePaths } : {}),
    ...(a.excludePaths ? { excludePaths: a.excludePaths } : {}),
  };
  return {
    fetchPage: (url) => deps.fetchHtml(url, fetchOpts),
    discoverLinks: (html, base) => extractLinks(html, base, scope),
    seedUrls: async (seed) => {
      // Apply the same scope to sitemap entries as to on-page links: wrap each in a
      // one-anchor doc and reuse extractLinks so include/exclude globs + same-origin
      // are honored identically (a scope-rejected sitemap URL yields []).
      const inScope = (u: string): boolean => extractLinks(`<a href="${u}"></a>`, seed, scope).length > 0;
      try {
        const origin = new URL(seed).origin;
        const root = parseSitemap(await deps.fetchHtml(`${origin}/sitemap.xml`, fetchOpts));
        const collected = [...root.urls];
        // One level of sitemap-index recursion: a sitemapindex points at child sitemaps
        // rather than pages, so fetch each child and merge its URLs (bounded so a huge
        // index can't fan out unboundedly). A child that fails to fetch is skipped.
        const MAX_CHILDREN = 25;
        for (const child of root.sitemaps.slice(0, MAX_CHILDREN)) {
          try {
            collected.push(...parseSitemap(await deps.fetchHtml(child, fetchOpts)).urls);
          } catch {
            // unreachable child sitemap -> skip
          }
        }
        return collected.filter(inScope);
      } catch {
        return []; // no/failed sitemap -> BFS-only discovery
      }
    },
  };
}

function traverseOpts(a: ScopeArgs): { maxPages?: number; maxDepth?: number } {
  return {
    ...(a.maxPages !== undefined ? { maxPages: a.maxPages } : {}),
    ...(a.maxDepth !== undefined ? { maxDepth: a.maxDepth } : {}),
  };
}

/** Register the multi-page traversal tools (hypercrawl_map + hypercrawl_crawl_site). */
export function registerSiteTools(server: McpServer, deps: SiteToolDeps): void {
  server.registerTool(
    "hypercrawl_map",
    {
      description:
        "Fast multi-page URL discovery for a domain: seeds from /sitemap.xml, then BFS-follows " +
        "on-page links, scoped same-origin by default (override with sameOrigin/includePaths/" +
        "excludePaths and bounded by maxPages/maxDepth). Returns the URL inventory only — no " +
        "content. Threads backend/headless (and the session/proxy the server is configured with) " +
        "so it can map authed sites. Returns { urls, count, stoppedReason }.",
      inputSchema: scopeShape,
    },
    async (a: ScopeArgs) => {
      const r = await traverse(a.url, traverseDeps(deps, a), traverseOpts(a));
      await deps.registry.recordRequest(deps.tenantId, new URL(a.url).hostname, "ok");
      return {
        content: [
          { type: "text" as const, text: JSON.stringify({ urls: r.urls, count: r.urls.length, stoppedReason: r.stoppedReason }, null, 2) },
        ],
      };
    },
  );

  server.registerTool(
    "hypercrawl_crawl_site",
    {
      description:
        "Crawl a whole site to markdown: discovers URLs like hypercrawl_map, then fetches each " +
        "discovered page and returns its LLM-ready markdown, bounded by maxPages/maxDepth. Same " +
        "scope + auth threading as hypercrawl_map. Per-page fetch failures are isolated (ok:false " +
        "with the error), never fatal. Returns { pages:[{url,markdown?,ok,error?}], count, stoppedReason }.",
      inputSchema: scopeShape,
    },
    async (a: ScopeArgs) => {
      // Capture each page's HTML during traversal so we render markdown from the pages
      // we already crawled — no second fetch. Pages are the ones actually visited
      // (bounded by maxPages/maxDepth/time), not every discovered-but-uncrawled URL.
      const htmlByUrl = new Map<string, string>();
      const tdeps: TraverseDeps = { ...traverseDeps(deps, a), onVisit: (u, html) => htmlByUrl.set(u, html) };
      const r = await traverse(a.url, tdeps, traverseOpts(a));
      const pages: { url: string; markdown?: string; ok: boolean; error?: string }[] = r.visited.map((v) =>
        v.ok
          ? { url: v.url, markdown: htmlToMarkdown(htmlByUrl.get(v.url) ?? ""), ok: true }
          : { url: v.url, ok: false, error: v.error },
      );
      await deps.registry.recordRequest(deps.tenantId, new URL(a.url).hostname, "ok");
      return {
        content: [
          { type: "text" as const, text: JSON.stringify({ pages, count: pages.length, stoppedReason: r.stoppedReason }, null, 2) },
        ],
      };
    },
  );
}
