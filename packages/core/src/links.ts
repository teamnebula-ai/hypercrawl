import * as cheerio from "cheerio";

export interface LinkScope {
  /** Keep only links on the same origin as baseUrl. Default true. */
  sameOrigin?: boolean;
  /** `*`-glob patterns; a URL pathname must match at least one when set. */
  includePaths?: string[];
  /** `*`-glob patterns; a URL pathname matching any is dropped (wins over include). */
  excludePaths?: string[];
}

/** Compile a `*`-glob (only `*` is special) into an anchored RegExp over the pathname. */
function globToRe(glob: string): RegExp {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function inScope(u: URL, baseOrigin: string, scope: LinkScope): boolean {
  if (scope.sameOrigin !== false && u.origin !== baseOrigin) return false;
  const path = u.pathname;
  if (scope.excludePaths?.some((g) => globToRe(g).test(path))) return false;
  if (scope.includePaths && !scope.includePaths.some((g) => globToRe(g).test(path))) return false;
  return true;
}

/**
 * The resolution base for relative links. Per the HTML spec a document's first
 * `<base href>` overrides the document URL as the base against which relative
 * URLs resolve (a relative `<base href>` is itself resolved against the document
 * URL). A missing/empty/unparseable one leaves the document URL as the base.
 */
function resolveDocumentBase($: cheerio.CheerioAPI, docUrl: URL): URL {
  const href = $("base[href]").first().attr("href");
  if (!href) return docUrl;
  try {
    return new URL(href, docUrl);
  } catch {
    return docUrl;
  }
}

/**
 * Extract all in-scope `<a href>` targets from rendered HTML. Resolves against
 * the document's `<base href>` (falling back to baseUrl), keeps http(s) only,
 * strips the fragment, dedupes, and applies scope (same-origin default +
 * include/exclude path globs). Same-origin scope is judged against the crawl
 * origin (baseUrl), not the `<base href>`. Pure — no network.
 */
export function extractLinks(html: string, baseUrl: string, scope: LinkScope = {}): string[] {
  const base = new URL(baseUrl);
  const $ = cheerio.load(html);
  const resolveBase = resolveDocumentBase($, base);
  const seen = new Set<string>();
  const out: string[] = [];
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    if (!href) return;
    let u: URL;
    try {
      u = new URL(href, resolveBase);
    } catch {
      return;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return;
    u.hash = "";
    const norm = u.toString();
    if (seen.has(norm)) return;
    if (!inScope(u, base.origin, scope)) return;
    seen.add(norm);
    out.push(norm);
  });
  return out;
}
