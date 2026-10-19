export interface TraverseDeps {
  /** Fetch a URL's rendered HTML. */
  fetchPage(url: string): Promise<string>;
  /** Extract the in-scope outbound links from a page (scope applied by the caller's impl). */
  discoverLinks(html: string, baseUrl: string): string[];
  /** Optional: seed the frontier (e.g. sitemap.xml URLs) before BFS. */
  seedUrls?(seed: string): Promise<string[]>;
  /** Optional: called with each successfully fetched page's HTML, so a caller can
   *  reuse it (e.g. render markdown) without a second fetch. Not called on failures. */
  onVisit?(url: string, html: string): void;
  /** Optional: awaited immediately before each fetch to pace requests (politeness).
   *  A per-host throttle spaces same-host requests; absent = no delay. */
  throttle?(url: string): Promise<void>;
}

export interface TraverseOpts {
  /** Max pages to FETCH before stopping, and the cap on the returned `urls`. Default 50. */
  maxPages?: number;
  /** Max link depth from the seed (0 = seed only). Default 3. */
  maxDepth?: number;
  /** Injectable clock for the time budget (defaults to Date.now). */
  now?(): number;
  /** Wall-clock budget in ms. Default: none. */
  timeoutMs?: number;
  /** Max pages fetched in parallel per wave. Default 3 (conservative/polite). */
  concurrency?: number;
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
  const concurrency = Math.max(1, opts.concurrency ?? 3);
  const now = opts.now ?? Date.now;
  const deadline = opts.timeoutMs !== undefined ? now() + opts.timeoutMs : Infinity;

  const seen = new Set<string>();
  const queue: Node[] = [];
  const admitted: string[] = [];
  const visited: VisitedEntry[] = [];

  const admit = (url: string, depth: number): boolean => {
    if (seen.has(url)) return false;
    seen.add(url);
    admitted.push(url);
    queue.push({ url, depth });
    return true;
  };

  admit(seed, 0);
  if (deps.seedUrls) {
    for (const u of await deps.seedUrls(seed)) admit(u, 0);
  }

  let fetched = 0;
  let depthCapped = false;
  let stoppedReason: TraverseResult["stoppedReason"] = "complete";

  while (queue.length > 0) {
    if (now() >= deadline) { stoppedReason = "time"; break; }
    if (fetched >= maxPages) { stoppedReason = "max_pages"; break; }
    // Take a wave of up to `concurrency` nodes, bounded by the remaining page budget so
    // parallelism can never overshoot maxPages. Fetch the wave in parallel, then process
    // results sequentially (so admit()'s dedup and the visited order stay deterministic).
    const batch = queue.splice(0, Math.min(concurrency, queue.length, maxPages - fetched));
    const settled = await Promise.all(
      batch.map(async (node) => {
        try {
          // Pace before fetching. A per-host throttle spaces same-host requests,
          // so concurrent wave members for one host queue into separate slots.
          if (deps.throttle) await deps.throttle(node.url);
          return { node, html: await deps.fetchPage(node.url), ok: true as const };
        } catch (err) {
          return { node, err, ok: false as const };
        }
      }),
    );
    for (const res of settled) {
      fetched++;
      if (!res.ok) {
        visited.push({ url: res.node.url, depth: res.node.depth, ok: false, error: res.err instanceof Error ? res.err.message : String(res.err) });
        continue;
      }
      visited.push({ url: res.node.url, depth: res.node.depth, ok: true });
      deps.onVisit?.(res.node.url, res.html);
      const links = deps.discoverLinks(res.html, res.node.url);
      if (res.node.depth >= maxDepth) {
        // At the depth boundary: don't enqueue, but if there were genuinely unexplored
        // links we're dropping, that's a real depth truncation worth reporting.
        if (links.some((l) => !seen.has(l))) depthCapped = true;
        continue;
      }
      for (const link of links) admit(link, res.node.depth + 1);
    }
  }

  // Frontier drained cleanly, but we dropped links at the depth boundary → report it.
  if (stoppedReason === "complete" && depthCapped) stoppedReason = "max_depth";
  // The inventory is bounded by maxPages too: the admitted frontier (on-page links +
  // sitemap seeds) can be far larger than what was fetched. BFS order keeps the
  // fetched pages first. A truncation not already explained by time is max_pages.
  if (admitted.length > maxPages && stoppedReason !== "time") stoppedReason = "max_pages";
  return { urls: admitted.slice(0, maxPages), visited, stoppedReason };
}
