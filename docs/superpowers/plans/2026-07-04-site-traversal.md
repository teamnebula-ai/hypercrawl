# Multi-page site traversal (map + crawl) Implementation Plan

> **STATUS — COMPLETE + EXTENDED (2026-07-04).** All tasks below shipped (PR #99, `03de873`), AND every "deferred to v1.1" item noted later in this plan was subsequently completed in the same effort — so the "v1 markdown-only / deferred" language below is historical, not the final state:
> - `crawl_site` **data intent** via the shared `acquire()` ladder + aggregate budget — DONE (`buildAcquireRunner`).
> - **sitemap-index recursion** in `seedUrls` — DONE.
> - **double-fetch eliminated** — `crawl_site` renders markdown from the pages traverse already fetched (`onVisit` hook) — DONE.
> - **`hypercrawl_search`** (DuckDuckGo front door) and opt-in **`respectRobots`** — DONE (PR #99 addendum).
> - Dependency audit driven to **0** (PRs #100/#101).
> - The three items previously listed as "genuinely-future" — cross-crawl change tracking, crawl concurrency, and additional SERP providers behind `serp.ts` — shipped on `feat/be-traversal-enhancements` (stateless `previousHashes`/`contentHash`/`removed`, budget-bounded parallel `concurrency`, and bing/brave/searxng providers). The remaining two deferred items — stateful DB-backed change tracking and change tracking for `intent=data` — shipped 2026-07-06 on `feat/be-stateful-change-tracking` (see `docs/superpowers/specs/2026-07-06-hypercrawl-stateful-change-tracking-design.md`).

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add in-house multi-page URL discovery (`hypercrawl_map`) and whole-site markdown crawl (`hypercrawl_crawl_site`) on top of the existing single-URL fetch, so HyperCrawl can traverse a domain (including authed sites) without adopting Firecrawl.

**Architecture:** Three pure/injectable core modules — `sitemap.ts` (parse sitemap XML), `links.ts` (extract + scope on-page links), `traverse.ts` (BFS orchestration core with injected fetch/discover) — mirror `acquire.ts`'s unit-testable style. Two thin MCP tools in a new `site-tools.ts` wire the core to the real `deps.fetchHtml` + `htmlToMarkdown`.

**Tech Stack:** TypeScript, cheerio (already a dep), zod (tool schemas), vitest.

## Global Constraints

- Language: TypeScript, ESM. Core imports use `.js` extensions (e.g. `from "./sitemap.js"`).
- Pure core modules (`sitemap.ts`, `links.ts`, `traverse.ts`) have NO browser/network/LLM import — all IO is injected. Testable with fakes, like `packages/core/src/acquire.ts`.
- Tests are vitest `*.test.ts` colocated in `src/`. Run from repo root: `npx vitest run <path>`.
- Tool handlers return `{ content: [{ type: "text" as const, text: string }] }`.
- Cookie/session-aware by construction: tools thread `FetchOptions` (`storageState`/`proxy`/`backend`/`headless`) through `deps.fetchHtml`; never hardcode.
- Same-origin traversal is the default; off-scope and non-http(s) links are dropped.
- Budget/limit trips return partial results with an explicit `stoppedReason` — never a silent truncation.
- Conventional Commits, `Co-Authored-By: Claude Fable 5 (1M context) <noreply@anthropic.com>`. Never `--no-verify`. Branch `feat/be-site-traversal` (already open as draft PR #99).

---

### Task 1: `sitemap.ts` — parse sitemap XML

**Files:**
- Create: `packages/core/src/sitemap.ts`
- Test: `packages/core/src/sitemap.test.ts`
- Modify: `packages/core/src/index.ts` (add barrel export)

**Interfaces:**
- Produces: `parseSitemap(xml: string): { urls: string[]; sitemaps: string[] }` — `urls` are `<url><loc>` page entries; `sitemaps` are `<sitemap><loc>` child-index entries (sitemap-index files). Malformed/empty input returns `{ urls: [], sitemaps: [] }`.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from "vitest";
import { parseSitemap } from "./sitemap.js";

describe("parseSitemap", () => {
  it("extracts page locs from a urlset", () => {
    const xml = `<?xml version="1.0"?><urlset><url><loc>https://x.test/a</loc></url><url><loc>https://x.test/b</loc></url></urlset>`;
    expect(parseSitemap(xml)).toEqual({ urls: ["https://x.test/a", "https://x.test/b"], sitemaps: [] });
  });
  it("extracts child sitemaps from a sitemapindex", () => {
    const xml = `<sitemapindex><sitemap><loc>https://x.test/sm1.xml</loc></sitemap></sitemapindex>`;
    expect(parseSitemap(xml)).toEqual({ urls: [], sitemaps: ["https://x.test/sm1.xml"] });
  });
  it("returns empty for malformed input", () => {
    expect(parseSitemap("not xml")).toEqual({ urls: [], sitemaps: [] });
    expect(parseSitemap("")).toEqual({ urls: [], sitemaps: [] });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/sitemap.test.ts`
Expected: FAIL — `parseSitemap` not exported / module not found.

- [ ] **Step 3: Write minimal implementation**

```ts
import * as cheerio from "cheerio";

/**
 * Parse a sitemap.xml document. Returns page `<url><loc>` entries and, for a
 * sitemap-index, the child `<sitemap><loc>` entries the caller then fetches.
 * Pure: given XML text, no network. Malformed input yields empty arrays.
 */
export function parseSitemap(xml: string): { urls: string[]; sitemaps: string[] } {
  if (!xml || !xml.trim()) return { urls: [], sitemaps: [] };
  let $: cheerio.CheerioAPI;
  try {
    $ = cheerio.load(xml, { xmlMode: true });
  } catch {
    return { urls: [], sitemaps: [] };
  }
  const text = (el: cheerio.Element): string => $(el).text().trim();
  const sitemaps = $("sitemap > loc").map((_, el) => text(el)).get().filter(Boolean);
  const urls = $("url > loc").map((_, el) => text(el)).get().filter(Boolean);
  return { urls, sitemaps };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/core/src/sitemap.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Add barrel export**

In `packages/core/src/index.ts`, add after the `acquire.js` export line:

```ts
export * from "./sitemap.js";
```

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/sitemap.ts packages/core/src/sitemap.test.ts packages/core/src/index.ts
git commit -m "feat(core): parse sitemap.xml + sitemap-index into url lists"
```

---

### Task 2: `links.ts` — extract + scope on-page links

**Files:**
- Create: `packages/core/src/links.ts`
- Test: `packages/core/src/links.test.ts`
- Modify: `packages/core/src/index.ts` (add barrel export)

**Interfaces:**
- Produces:
  - `interface LinkScope { sameOrigin?: boolean; includePaths?: string[]; excludePaths?: string[] }`
  - `extractLinks(html: string, baseUrl: string, scope?: LinkScope): string[]` — all `<a href>` resolved against `baseUrl`, http(s) only, fragments stripped, deduped, in-scope only. `sameOrigin` defaults to `true`. `includePaths`/`excludePaths` are `*`-glob patterns matched against the URL pathname (exclude wins over include).

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from "vitest";
import { extractLinks } from "./links.js";

const base = "https://x.test/dir/page";
describe("extractLinks", () => {
  it("resolves relative + absolute, keeps same-origin, strips fragments, dedupes", () => {
    const html = `<a href="/a">a</a><a href="b">b</a><a href="https://x.test/a#frag">a-dupe</a><a href="https://other.test/z">off</a><a href="mailto:x@y.z">m</a>`;
    expect(extractLinks(html, base)).toEqual(["https://x.test/a", "https://x.test/dir/b"]);
  });
  it("applies include/exclude path globs (exclude wins)", () => {
    const html = `<a href="/blog/1">1</a><a href="/blog/2">2</a><a href="/admin/x">x</a>`;
    expect(extractLinks(html, base, { includePaths: ["/blog/*"], excludePaths: ["/blog/2"] })).toEqual(["https://x.test/blog/1"]);
  });
  it("allows cross-origin when sameOrigin is false", () => {
    const html = `<a href="https://other.test/z">off</a>`;
    expect(extractLinks(html, base, { sameOrigin: false })).toEqual(["https://other.test/z"]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/links.test.ts`
Expected: FAIL — `extractLinks` not found.

- [ ] **Step 3: Write minimal implementation**

```ts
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
 * Extract all in-scope `<a href>` targets from rendered HTML. Resolves against
 * baseUrl, keeps http(s) only, strips the fragment, dedupes, and applies scope
 * (same-origin default + include/exclude path globs). Pure — no network.
 */
export function extractLinks(html: string, baseUrl: string, scope: LinkScope = {}): string[] {
  const base = new URL(baseUrl);
  const $ = cheerio.load(html);
  const seen = new Set<string>();
  const out: string[] = [];
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    if (!href) return;
    let u: URL;
    try {
      u = new URL(href, base);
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/core/src/links.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Add barrel export**

In `packages/core/src/index.ts`, add after the `sitemap.js` export line:

```ts
export * from "./links.js";
```

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/links.ts packages/core/src/links.test.ts packages/core/src/index.ts
git commit -m "feat(core): extract + same-origin/path-scope on-page links"
```

---

### Task 3: `traverse.ts` — BFS orchestration core

**Files:**
- Create: `packages/core/src/traverse.ts`
- Test: `packages/core/src/traverse.test.ts`
- Modify: `packages/core/src/index.ts` (add barrel export)

**Interfaces:**
- Consumes: nothing from Tasks 1-2 directly (IO injected).
- Produces:
  - `interface TraverseDeps { fetchPage(url: string): Promise<string>; discoverLinks(html: string, baseUrl: string): string[]; seedUrls?(seed: string): Promise<string[]> }`
  - `interface TraverseOpts { maxPages?: number; maxDepth?: number; now?(): number; timeoutMs?: number }`
  - `interface VisitedEntry { url: string; depth: number; ok: boolean; error?: string }`
  - `interface TraverseResult { urls: string[]; visited: VisitedEntry[]; stoppedReason: "complete" | "max_pages" | "max_depth" | "time" }`
  - `traverse(seed: string, deps: TraverseDeps, opts?: TraverseOpts): Promise<TraverseResult>`

Behavior: seed the frontier at depth 0 with the seed URL plus any `seedUrls(seed)` (sitemap) results. BFS: pop, fetch, discover links, enqueue unseen in-scope links at depth+1 (scope is applied by the injected `discoverLinks`). Stop when the frontier empties (`complete`), `maxPages` fetched (`max_pages`), no node under `maxDepth` remains (`max_depth`), or `timeoutMs` elapsed (`time`). `urls` = every URL admitted to the frontier (seed + sitemap + discovered), deduped, in BFS order. A `fetchPage` throw records `ok:false` on that entry and continues.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from "vitest";
import { traverse, type TraverseDeps } from "./traverse.js";

/** Fake site: url -> outbound links. */
function fakeDeps(graph: Record<string, string[]>, seed: string[] = []): TraverseDeps {
  return {
    fetchPage: async (url) => (url in graph ? `HTML:${url}` : (() => { throw new Error("404"); })()),
    discoverLinks: (html) => graph[html.replace("HTML:", "")] ?? [],
    seedUrls: async () => seed,
  };
}

describe("traverse", () => {
  it("BFS-discovers reachable urls, deduping cycles", async () => {
    const graph = { "https://x.test/": ["https://x.test/a", "https://x.test/b"], "https://x.test/a": ["https://x.test/"], "https://x.test/b": [] };
    const r = await traverse("https://x.test/", fakeDeps(graph));
    expect(r.stoppedReason).toBe("complete");
    expect(r.urls.sort()).toEqual(["https://x.test/", "https://x.test/a", "https://x.test/b"]);
  });
  it("honors maxPages and reports the stop reason", async () => {
    const graph = { "https://x.test/": ["https://x.test/a", "https://x.test/b", "https://x.test/c"], "https://x.test/a": [], "https://x.test/b": [], "https://x.test/c": [] };
    const r = await traverse("https://x.test/", fakeDeps(graph), { maxPages: 2 });
    expect(r.stoppedReason).toBe("max_pages");
    expect(r.visited.filter((v) => v.ok).length).toBe(2);
  });
  it("honors maxDepth (depth 0 = seed only)", async () => {
    const graph = { "https://x.test/": ["https://x.test/a"], "https://x.test/a": ["https://x.test/b"], "https://x.test/b": [] };
    const r = await traverse("https://x.test/", fakeDeps(graph), { maxDepth: 1 });
    expect(r.urls).toContain("https://x.test/a");
    expect(r.urls).not.toContain("https://x.test/b");
  });
  it("seeds the frontier from seedUrls (sitemap) and records fetch failures", async () => {
    const graph = { "https://x.test/": [] };
    const r = await traverse("https://x.test/", fakeDeps(graph, ["https://x.test/dead"]));
    expect(r.urls).toContain("https://x.test/dead");
    expect(r.visited.find((v) => v.url === "https://x.test/dead")?.ok).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/traverse.test.ts`
Expected: FAIL — `traverse` not found.

- [ ] **Step 3: Write minimal implementation**

```ts
export interface TraverseDeps {
  /** Fetch a URL's rendered HTML. */
  fetchPage(url: string): Promise<string>;
  /** Extract the in-scope outbound links from a page (scope applied by the caller's impl). */
  discoverLinks(html: string, baseUrl: string): string[];
  /** Optional: seed the frontier (e.g. sitemap.xml URLs) before BFS. */
  seedUrls?(seed: string): Promise<string[]>;
}

export interface TraverseOpts {
  /** Max pages to FETCH before stopping. Default 50. */
  maxPages?: number;
  /** Max link depth from the seed (0 = seed only). Default 3. */
  maxDepth?: number;
  /** Injectable clock for the time budget (defaults to Date.now). */
  now?(): number;
  /** Wall-clock budget in ms. Default: none. */
  timeoutMs?: number;
}

export interface VisitedEntry {
  url: string;
  depth: number;
  ok: boolean;
  error?: string;
}

export interface TraverseResult {
  urls: string[];
  visited: VisitedEntry[];
  stoppedReason: "complete" | "max_pages" | "max_depth" | "time";
}

interface Node {
  url: string;
  depth: number;
}

/**
 * Breadth-first site traversal. Pure orchestration: all IO (fetch, link discovery,
 * sitemap seeding) is injected, so it unit-tests with fakes — no browser/network of
 * its own (mirrors acquire.ts). Enforces page/depth/time caps and returns partial
 * results with an explicit stoppedReason on any trip (never a silent truncation).
 */
export async function traverse(seed: string, deps: TraverseDeps, opts: TraverseOpts = {}): Promise<TraverseResult> {
  const maxPages = opts.maxPages ?? 50;
  const maxDepth = opts.maxDepth ?? 3;
  const now = opts.now ?? Date.now;
  const deadline = opts.timeoutMs !== undefined ? now() + opts.timeoutMs : Infinity;

  const seen = new Set<string>();
  const queue: Node[] = [];
  const admitted: string[] = [];
  const visited: VisitedEntry[] = [];

  const admit = (url: string, depth: number): void => {
    if (seen.has(url)) return;
    seen.add(url);
    admitted.push(url);
    queue.push({ url, depth });
  };

  admit(seed, 0);
  if (deps.seedUrls) {
    for (const u of await deps.seedUrls(seed)) admit(u, 0);
  }

  let fetched = 0;
  let stoppedReason: TraverseResult["stoppedReason"] = "complete";

  while (queue.length > 0) {
    if (now() >= deadline) { stoppedReason = "time"; break; }
    if (fetched >= maxPages) { stoppedReason = "max_pages"; break; }
    const node = queue.shift() as Node;
    let html: string;
    try {
      html = await deps.fetchPage(node.url);
      fetched++;
      visited.push({ url: node.url, depth: node.depth, ok: true });
    } catch (err) {
      fetched++;
      visited.push({ url: node.url, depth: node.depth, ok: false, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    if (node.depth >= maxDepth) continue;
    for (const link of deps.discoverLinks(html, node.url)) admit(link, node.depth + 1);
  }

  // If we stopped only because everything left exceeds maxDepth, say so.
  if (stoppedReason === "complete" && admitted.some((u) => !visited.find((v) => v.url === u))) {
    stoppedReason = "max_depth";
  }
  return { urls: admitted, visited, stoppedReason };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/core/src/traverse.test.ts`
Expected: PASS (4 tests). If the `max_depth` heuristic misfires for the maxPages test, gate it: only promote to `max_depth` when `stoppedReason === "complete"` AND `fetched < maxPages` AND there are unvisited admitted URLs — adjust inline and re-run.

- [ ] **Step 5: Add barrel export**

In `packages/core/src/index.ts`, add after the `links.js` export line:

```ts
export * from "./traverse.js";
```

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/traverse.ts packages/core/src/traverse.test.ts packages/core/src/index.ts
git commit -m "feat(core): BFS site-traversal orchestration core (injected IO)"
```

---

### Task 4: `site-tools.ts` — `hypercrawl_map` + `hypercrawl_crawl_site`

**Files:**
- Create: `packages/mcp-server/src/site-tools.ts`
- Test: `packages/mcp-server/src/site-tools.test.ts`
- Modify: `packages/mcp-server/src/index.ts` (call `registerSiteTools`)

**Interfaces:**
- Consumes: `parseSitemap`, `extractLinks`, `traverse`, `htmlToMarkdown` from `@hypercrawl/core`; `traverse`'s deps/opts types.
- Produces: `registerSiteTools(server: McpServer, deps: SiteToolDeps): void` where `SiteToolDeps = { fetchHtml(url: string, opts?: FetchOptions): Promise<string>; registry: { recordRequest(tenantId: string, host: string, status: string): Promise<unknown> }; tenantId: string }`.

Both tools build the traversal `deps` from `deps.fetchHtml`:
- `fetchPage(url)` = `deps.fetchHtml(url, fetchOpts)`.
- `discoverLinks(html, base)` = `extractLinks(html, base, { sameOrigin, includePaths, excludePaths })`.
- `seedUrls(seed)` = fetch `${origin}/sitemap.xml` via `deps.fetchHtml` (catch → ""), `parseSitemap`, return in-scope `urls` (child sitemaps are not recursed in v1 — noted).

`hypercrawl_map` output: `{ urls: string[]; count: number; stoppedReason: string }`.
`hypercrawl_crawl_site` output: `{ pages: { url: string; markdown?: string; ok: boolean; error?: string }[]; count: number; stoppedReason: string }` — fetch each discovered URL again for markdown under the same `maxPages` cap (reuse the `visited` HTML is not retained by traverse in v1; a second fetch keeps traverse pure — noted as a v1.1 optimization).

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect, beforeEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerSiteTools } from "./site-tools.js";

const SITE: Record<string, string> = {
  "https://x.test/": `<a href="/a">a</a><a href="/b">b</a>`,
  "https://x.test/a": `<h1>A</h1><a href="/">home</a>`,
  "https://x.test/b": `<h1>B</h1>`,
  "https://x.test/sitemap.xml": `<urlset><url><loc>https://x.test/c</loc></url></urlset>`,
  "https://x.test/c": `<h1>C</h1>`,
};

async function connect() {
  const server = new McpServer({ name: "t", version: "0" });
  registerSiteTools(server, {
    fetchHtml: async (url) => SITE[url] ?? "",
    registry: { recordRequest: async () => undefined },
    tenantId: "t",
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
function parse(res: any) { return JSON.parse(res.content[0].text); }

describe("site tools", () => {
  let client: Awaited<ReturnType<typeof connect>>;
  beforeEach(async () => { client = await connect(); });

  it("hypercrawl_map returns the same-origin url inventory incl. sitemap seeds", async () => {
    const out = parse(await client.callTool({ name: "hypercrawl_map", arguments: { url: "https://x.test/" } }));
    expect(out.urls.sort()).toEqual(["https://x.test/", "https://x.test/a", "https://x.test/b", "https://x.test/c"]);
    expect(out.count).toBe(4);
  });

  it("hypercrawl_crawl_site returns markdown per discovered page", async () => {
    const out = parse(await client.callTool({ name: "hypercrawl_crawl_site", arguments: { url: "https://x.test/", maxPages: 10 } }));
    const a = out.pages.find((p: any) => p.url === "https://x.test/a");
    expect(a.ok).toBe(true);
    expect(a.markdown).toContain("A");
  });

  it("hypercrawl_map honors maxPages with a stopped reason", async () => {
    const out = parse(await client.callTool({ name: "hypercrawl_map", arguments: { url: "https://x.test/", maxPages: 1 } }));
    expect(out.stoppedReason).toBe("max_pages");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/mcp-server/src/site-tools.test.ts`
Expected: FAIL — `registerSiteTools` not found.

- [ ] **Step 3: Write minimal implementation**

```ts
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { parseSitemap, extractLinks, traverse, htmlToMarkdown, type TraverseDeps } from "@hypercrawl/core";

export interface SiteToolDeps {
  fetchHtml: (url: string, opts?: { backend?: "playwright" | "puppeteer"; headless?: boolean }) => Promise<string>;
  registry: { recordRequest: (tenantId: string, host: string, status: string) => Promise<unknown> };
  tenantId: string;
}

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

type ScopeArgs = {
  url: string; maxPages?: number; maxDepth?: number; sameOrigin?: boolean;
  includePaths?: string[]; excludePaths?: string[];
  backend?: "playwright" | "puppeteer"; headless?: boolean;
};

/** Build traverse() deps from the injected fetch, applying link scope + sitemap seeding. */
function traverseDeps(deps: SiteToolDeps, a: ScopeArgs): TraverseDeps {
  const fetchOpts = { ...(a.backend ? { backend: a.backend } : {}), ...(a.headless !== undefined ? { headless: a.headless } : {}) };
  const scope = {
    ...(a.sameOrigin !== undefined ? { sameOrigin: a.sameOrigin } : {}),
    ...(a.includePaths ? { includePaths: a.includePaths } : {}),
    ...(a.excludePaths ? { excludePaths: a.excludePaths } : {}),
  };
  return {
    fetchPage: (url) => deps.fetchHtml(url, fetchOpts),
    discoverLinks: (html, base) => extractLinks(html, base, scope),
    seedUrls: async (seed) => {
      try {
        const origin = new URL(seed).origin;
        const xml = await deps.fetchHtml(`${origin}/sitemap.xml`, fetchOpts);
        const { urls } = parseSitemap(xml);
        return urls.filter((u) => extractLinks(`<a href="${u}"></a>`, seed, scope).length > 0);
      } catch {
        return [];
      }
    },
  };
}

const traverseOpts = (a: ScopeArgs) => ({
  ...(a.maxPages !== undefined ? { maxPages: a.maxPages } : {}),
  ...(a.maxDepth !== undefined ? { maxDepth: a.maxDepth } : {}),
});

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
      return { content: [{ type: "text" as const, text: JSON.stringify({ urls: r.urls, count: r.urls.length, stoppedReason: r.stoppedReason }, null, 2) }] };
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
      const r = await traverse(a.url, traverseDeps(deps, a), traverseOpts(a));
      const fetchOpts = { ...(a.backend ? { backend: a.backend } : {}), ...(a.headless !== undefined ? { headless: a.headless } : {}) };
      const pages: { url: string; markdown?: string; ok: boolean; error?: string }[] = [];
      for (const url of r.urls) {
        try {
          const html = await deps.fetchHtml(url, fetchOpts);
          pages.push({ url, markdown: htmlToMarkdown(html), ok: true });
        } catch (err) {
          pages.push({ url, ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      }
      await deps.registry.recordRequest(deps.tenantId, new URL(a.url).hostname, "ok");
      return { content: [{ type: "text" as const, text: JSON.stringify({ pages, count: pages.length, stoppedReason: r.stoppedReason }, null, 2) }] };
    },
  );
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/mcp-server/src/site-tools.test.ts`
Expected: PASS (3 tests). The map maxPages test: with `maxPages:1` only the seed is fetched, so BFS never discovers `/a`,`/b`; sitemap seeding still admits `/c` at depth 0 (admitted != fetched), so `stoppedReason` is `max_pages`. If the assertion fails because sitemap seeding pushes the count, keep the assertion on `stoppedReason` only (already the case).

- [ ] **Step 5: Wire into the server**

In `packages/mcp-server/src/index.ts`: add the import near the other `@hypercrawl/core` / local imports:

```ts
import { registerSiteTools } from "./site-tools.js";
```

Then, immediately after the `const server = new McpServer({ name: "hypercrawl", version: deps.version });` line, add:

```ts
  registerSiteTools(server, { fetchHtml: deps.fetchHtml, registry: deps.registry, tenantId: deps.tenantId });
```

- [ ] **Step 6: Run the mcp-server tests + typecheck**

Run: `npx vitest run packages/mcp-server` then `npm run build`
Expected: all tests PASS; build succeeds (no TS errors).

- [ ] **Step 7: Commit**

```bash
git add packages/mcp-server/src/site-tools.ts packages/mcp-server/src/site-tools.test.ts packages/mcp-server/src/index.ts
git commit -m "feat(mcp): hypercrawl_map + hypercrawl_crawl_site site-traversal tools"
```

---

### Task 5: Full suite, docs, PR out of draft

**Files:**
- Modify: `packages/mcp-server/src/server.test.ts` (add the two new tool names to the "lists all tools" assertion if one exists)
- Modify: `README.md` and/or `docs/USAGE.md` (one-line entries for the two tools)

- [ ] **Step 1: Update the tool-list test if present**

Run: `grep -n "hypercrawl_status\|hypercrawl_crawl\b" packages/mcp-server/src/server.test.ts`
If a test asserts the full tool-name set, add `"hypercrawl_map"` and `"hypercrawl_crawl_site"` to the expected list.

- [ ] **Step 2: Run the entire suite + build**

Run: `npx vitest run` then `npm run build`
Expected: green across all packages; build clean.

- [ ] **Step 3: Document the tools**

Add to the tool list in `README.md` (and `docs/USAGE.md` if it enumerates tools):

```
- hypercrawl_map — discover every same-origin URL on a site (sitemap + BFS link-follow), scoped/bounded.
- hypercrawl_crawl_site — crawl a whole site to markdown (discover, then fetch each page), auth/scope-aware.
```

- [ ] **Step 4: Commit + flip PR to ready**

```bash
git add README.md docs/USAGE.md packages/mcp-server/src/server.test.ts
git commit -m "docs(mcp): document hypercrawl_map + hypercrawl_crawl_site; wire tool-list test"
git push
gh pr ready 99
```

---

## Self-Review

**Spec coverage:** map → Task 4 `hypercrawl_map`; crawl → Task 4 `hypercrawl_crawl_site` (markdown v1, data-intent explicitly deferred — noted below); sitemap → Task 1; link extraction + scope → Task 2; BFS core + budget/limits + loud stop → Task 3; cookie/auth-aware → `FetchOptions` threading in Task 4; testing → tests in every task. Search + robots.txt: out of scope per spec.

**Scope deviation from the approved spec (flagged):** the spec's `hypercrawl_crawl_site` data-intent (feed each URL through `acquire()`) is deferred to v1.1 to avoid refactoring the shipped `hypercrawl_acquire` inline wiring in this PR. v1 crawl returns markdown per page (Firecrawl `/crawl`'s default). Call this out in the PR + to Shawn.

**Placeholder scan:** none — every step has real code/commands.

**Type consistency:** `TraverseDeps`/`TraverseOpts`/`TraverseResult` defined in Task 3 and consumed unchanged in Task 4; `extractLinks(html, base, scope)` and `parseSitemap(xml)` signatures match Tasks 1-2; tool output shapes match the test assertions.

**Known v1 simplifications (documented, not gaps):** (1) sitemap-index children are not recursed; (2) `crawl_site` re-fetches each URL for markdown rather than reusing traverse's fetch (keeps the core pure) — both are v1.1 optimizations.
