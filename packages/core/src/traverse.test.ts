import { describe, it, expect } from "vitest";
import { traverse, type TraverseDeps } from "./traverse.js";

/** Fake site: url -> outbound links. */
function fakeDeps(graph: Record<string, string[]>, seed: string[] = []): TraverseDeps {
  return {
    fetchPage: async (url) => {
      if (url in graph) return `HTML:${url}`;
      throw new Error("404");
    },
    discoverLinks: (html) => graph[html.replace("HTML:", "")] ?? [],
    seedUrls: async () => seed,
  };
}

describe("traverse", () => {
  it("BFS-discovers reachable urls, deduping cycles", async () => {
    const graph = {
      "https://x.test/": ["https://x.test/a", "https://x.test/b"],
      "https://x.test/a": ["https://x.test/"],
      "https://x.test/b": [],
    };
    const r = await traverse("https://x.test/", fakeDeps(graph));
    expect(r.stoppedReason).toBe("complete");
    expect(r.urls.sort()).toEqual(["https://x.test/", "https://x.test/a", "https://x.test/b"]);
  });
  it("honors maxPages and reports the stop reason", async () => {
    const graph = {
      "https://x.test/": ["https://x.test/a", "https://x.test/b", "https://x.test/c"],
      "https://x.test/a": [],
      "https://x.test/b": [],
      "https://x.test/c": [],
    };
    const r = await traverse("https://x.test/", fakeDeps(graph), { maxPages: 2 });
    expect(r.stoppedReason).toBe("max_pages");
    expect(r.visited.filter((v) => v.ok).length).toBe(2);
  });
  it("caps the returned url inventory at maxPages, keeping BFS order", async () => {
    const children = Array.from({ length: 10 }, (_, i) => `https://x.test/${i + 1}`);
    const graph: Record<string, string[]> = { "https://x.test/": children };
    for (const u of children) graph[u] = [];
    const r = await traverse("https://x.test/", fakeDeps(graph), { maxPages: 3 });
    expect(r.urls).toEqual(["https://x.test/", "https://x.test/1", "https://x.test/2"]);
    expect(r.stoppedReason).toBe("max_pages");
  });
  it("caps sitemap-seeded urls at maxPages and keeps the time stop reason", async () => {
    const seeds = ["https://x.test/s1", "https://x.test/s2", "https://x.test/s3"];
    const graph: Record<string, string[]> = { "https://x.test/": [] };
    for (const u of seeds) graph[u] = [];
    const r = await traverse("https://x.test/", fakeDeps(graph, seeds), { maxPages: 2, timeoutMs: 0, now: () => 0 });
    expect(r.urls).toHaveLength(2);
    expect(r.stoppedReason).toBe("time");
  });
  it("honors maxDepth (depth 0 = seed only)", async () => {
    const graph = {
      "https://x.test/": ["https://x.test/a"],
      "https://x.test/a": ["https://x.test/b"],
      "https://x.test/b": [],
    };
    const r = await traverse("https://x.test/", fakeDeps(graph), { maxDepth: 1 });
    expect(r.urls).toContain("https://x.test/a");
    expect(r.urls).not.toContain("https://x.test/b");
  });
  it("awaits the throttle before fetching each page (politeness)", async () => {
    const log: string[] = [];
    const graph = {
      "https://x.test/": ["https://x.test/a", "https://x.test/b"],
      "https://x.test/a": [],
      "https://x.test/b": [],
    };
    const deps: TraverseDeps = {
      fetchPage: async (url) => {
        log.push(`fetch:${url}`);
        return `HTML:${url}`;
      },
      discoverLinks: (html) => graph[html.replace("HTML:", "") as keyof typeof graph] ?? [],
      throttle: async (url) => {
        log.push(`throttle:${url}`);
      },
    };
    await traverse("https://x.test/", deps, { concurrency: 1 });
    // Every fetched url is throttled immediately before its fetch.
    for (const url of ["https://x.test/", "https://x.test/a", "https://x.test/b"]) {
      const ti = log.indexOf(`throttle:${url}`);
      const fi = log.indexOf(`fetch:${url}`);
      expect(ti).toBeGreaterThanOrEqual(0);
      expect(fi).toBe(ti + 1);
    }
  });

  it("seeds the frontier from seedUrls (sitemap) and records fetch failures", async () => {
    const graph = { "https://x.test/": [] };
    const r = await traverse("https://x.test/", fakeDeps(graph, ["https://x.test/dead"]));
    expect(r.urls).toContain("https://x.test/dead");
    expect(r.visited.find((v) => v.url === "https://x.test/dead")?.ok).toBe(false);
  });
  it("fetches up to `concurrency` pages in parallel, never exceeding it", async () => {
    const graph: Record<string, string[]> = {
      "https://x.test/": ["https://x.test/1", "https://x.test/2", "https://x.test/3", "https://x.test/4", "https://x.test/5", "https://x.test/6"],
    };
    for (let i = 1; i <= 6; i++) graph[`https://x.test/${i}`] = [];
    let inflight = 0;
    let maxInflight = 0;
    const deps: TraverseDeps = {
      fetchPage: async (url) => {
        inflight++;
        maxInflight = Math.max(maxInflight, inflight);
        await new Promise((r) => setTimeout(r, 5));
        inflight--;
        return `HTML:${url}`;
      },
      discoverLinks: (html) => graph[html.replace("HTML:", "")] ?? [],
    };
    const r = await traverse("https://x.test/", deps, { concurrency: 3 });
    expect(r.urls.length).toBe(7); // seed + 6 children all crawled
    expect(maxInflight).toBeGreaterThan(1); // actually parallel
    expect(maxInflight).toBeLessThanOrEqual(3); // never exceeds the limit
  });
  it("concurrency never overshoots maxPages", async () => {
    const graph: Record<string, string[]> = { "https://x.test/": ["https://x.test/a", "https://x.test/b", "https://x.test/c", "https://x.test/d"] };
    for (const p of ["a", "b", "c", "d"]) graph[`https://x.test/${p}`] = [];
    let fetched = 0;
    const deps: TraverseDeps = {
      fetchPage: async (url) => { fetched++; return `HTML:${url}`; },
      discoverLinks: (html) => graph[html.replace("HTML:", "")] ?? [],
    };
    const r = await traverse("https://x.test/", deps, { concurrency: 5, maxPages: 3 });
    expect(fetched).toBe(3);
    expect(r.stoppedReason).toBe("max_pages");
  });
  it("invokes onVisit(url, html) once per successfully fetched page, never on failures", async () => {
    const graph = { "https://x.test/": ["https://x.test/a"], "https://x.test/a": [] };
    const seen: Record<string, string> = {};
    const deps: TraverseDeps = { ...fakeDeps(graph, ["https://x.test/dead"]), onVisit: (url, html) => { seen[url] = html; } };
    await traverse("https://x.test/", deps);
    expect(seen["https://x.test/"]).toBe("HTML:https://x.test/");
    expect(seen["https://x.test/a"]).toBe("HTML:https://x.test/a");
    expect(seen["https://x.test/dead"]).toBeUndefined(); // fetch threw -> no onVisit
  });
});
