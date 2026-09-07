/**
 * rest-wiring tests — the façade operation adapters over a fake ServerDeps. No
 * network: fetchHtml is stubbed, so crawl's html->markdown conversion and
 * search's fetch->parse are verified directly.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { buildRestFacadeDeps, REST_OPENAPI_SPEC } from "./rest-wiring.js";
import { handleRest } from "./rest-facade.js";
import type { ServerDeps } from "./index.js";
import { mapProfile } from "@hypercrawl/platforms";

const platformMocks = vi.hoisted(() => ({
  platformFetch: vi.fn(),
}));

vi.mock("@hypercrawl/platforms", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hypercrawl/platforms")>()),
  platformFetch: platformMocks.platformFetch,
}));

function fakeDeps(html: string): ServerDeps {
  return {
    fetchHtml: async () => html,
    registry: {
      recordRequest: async () => undefined,
    } as unknown as ServerDeps["registry"],
    tenantId: "local",
    version: "test",
  } as ServerDeps;
}

describe("buildRestFacadeDeps", () => {
  it("crawl converts fetched html to markdown", async () => {
    const rest = buildRestFacadeDeps(fakeDeps("<h1>Title</h1><p>Body</p>"), {});
    const out = (await rest.crawl("https://x.test/", {})) as { url: string; markdown: string };
    expect(out.url).toBe("https://x.test/");
    expect(out.markdown).toContain("Title");
    expect(out.markdown).toContain("Body");
  });

  it("crawl returns raw html when format=html", async () => {
    const rest = buildRestFacadeDeps(fakeDeps("<h1>Raw</h1>"), {});
    const out = (await rest.crawl("https://x.test/", { format: "html" })) as { html: string };
    expect(out.html).toBe("<h1>Raw</h1>");
  });

  it("search fetches the provider URL and parses organic results", async () => {
    // A minimal DuckDuckGo results row the parser recognizes.
    const ddg = `<a class="result__a" href="https://ex.com/a">Example A</a>`;
    const rest = buildRestFacadeDeps(fakeDeps(ddg), {});
    const out = (await rest.search("hello", {})) as {
      query: string;
      provider: string;
      results: Array<{ url: string; title: string }>;
    };
    expect(out.query).toBe("hello");
    expect(out.provider).toBe("duckduckgo");
    expect(out.results.length).toBeGreaterThanOrEqual(1);
    expect(out.results[0]!.url).toContain("ex.com");
  });

  it("exposes the OpenAPI spec as the façade's openApiSpec", () => {
    const rest = buildRestFacadeDeps(fakeDeps(""), {});
    expect(rest.openApiSpec).toBe(REST_OPENAPI_SPEC);
  });

  it("returns 503 on an authed route when no resolveTenant is wired (auth unavailable)", async () => {
    const rest = buildRestFacadeDeps(fakeDeps(""), {});
    expect(rest.resolveTenant).toBeUndefined();
    const res = await handleRest(
      { method: "POST", path: "/v1/crawl", headers: { authorization: "Bearer hc_x" }, body: { url: "https://x/" } },
      rest,
    );
    expect(res.status).toBe(503);
  });

  it("preserves the provider record ID in an Instagram discovery profile", async () => {
    platformMocks.platformFetch.mockResolvedValueOnce({
      platform: "instagram",
      records: [
        {
          id: "987654321",
          url: "https://www.instagram.com/americatechinc/",
          fields: { username: "americatechinc", followerCount: 1200, postCount: 34 },
        },
      ],
      meta: { fetchedAt: "2026-09-05T00:00:00.000Z" },
    });
    const rest = buildRestFacadeDeps(fakeDeps(""), {});

    const out = await rest.instagramDiscover("https://www.instagram.com/americatechinc/", {
      searchTerms: [],
      limit: 25,
    });

    expect(out.profile).toMatchObject({ id: "987654321", username: "americatechinc" });
  });

  it.each([987654321, "987654321"])("carries a mapped provider ID %s through discovery", async (id) => {
    platformMocks.platformFetch.mockResolvedValueOnce({
      platform: "instagram",
      records: mapProfile({ id, username: "americatechinc", follower_count: 1200 }),
    });
    const rest = buildRestFacadeDeps(fakeDeps(""), {});
    const out = await rest.instagramDiscover("https://www.instagram.com/americatechinc/", {
      searchTerms: [], limit: 1,
    });
    expect(out.profile).toMatchObject({ id: "987654321", username: "americatechinc", followersCount: 1200 });
  });

  it("does not turn a numeric username into an Instagram identity", async () => {
    platformMocks.platformFetch.mockResolvedValueOnce({
      platform: "instagram",
      records: mapProfile({ username: "12345", follower_count: 1200 }),
    });
    const rest = buildRestFacadeDeps(fakeDeps(""), {});
    const out = await rest.instagramDiscover("https://www.instagram.com/12345/", { searchTerms: [], limit: 1 });
    expect(out.profile).not.toHaveProperty("id");
    expect(out.profile.username).toBe("12345");
  });
});

describe("toDiscoveryProfile", () => {
  it("emits both spellings, because the two sides disagree", async () => {
    // mapProfile emits followerCount/postCount (singular); the consumer scores
    // on followersCount/postsCount (plural) with a followers/posts fallback.
    // Unmapped this is not a type error and not a runtime error: every account
    // simply scores zero followers and is rejected as "fewer_than_500_followers".
    const { toDiscoveryProfile } = await import("./rest-wiring.js");
    const out = toDiscoveryProfile({ username: "a", followerCount: 1200, postCount: 34, biography: "hi" });
    expect(out).toMatchObject({
      username: "a",
      biography: "hi",
      followerCount: 1200,
      followersCount: 1200,
      followers: 1200,
      postCount: 34,
      postsCount: 34,
      posts: 34,
    });
  });

  it("omits the aliases when the source field is absent or not a number", async () => {
    const { toDiscoveryProfile } = await import("./rest-wiring.js");
    const out = toDiscoveryProfile({ username: "a", followerCount: "many" });
    expect(out).not.toHaveProperty("followersCount");
    expect(out).not.toHaveProperty("posts");
  });

  it("omits an absent, empty, or non-string provider identity", async () => {
    const { toDiscoveryProfile } = await import("./rest-wiring.js");

    expect(toDiscoveryProfile({ username: "a" })).not.toHaveProperty("id");
    expect(toDiscoveryProfile({ username: "a" }, "")).not.toHaveProperty("id");
    expect(toDiscoveryProfile({ username: "a" }, 123)).not.toHaveProperty("id");
    expect(toDiscoveryProfile({ username: "a" }, "americatechinc")).not.toHaveProperty("id");
  });

  it("uses the provider identity instead of an untrusted fields.id value", async () => {
    const { toDiscoveryProfile } = await import("./rest-wiring.js");

    expect(toDiscoveryProfile({ username: "a", id: "field-id" }, "987654321")).toMatchObject({
      id: "987654321",
    });
  });

  it("omits a fields.id when no valid provider identity exists", async () => {
    const { toDiscoveryProfile } = await import("./rest-wiring.js");
    for (const id of [undefined, "", "username:12345", 123]) {
      expect(toDiscoveryProfile({ username: "a", id: "987654321" }, id)).not.toHaveProperty("id");
    }
  });
});

/**
 * search must distinguish THREE outcomes, not two. A rate-limited engine still
 * answers 200 with an interstitial that parses to zero organic results, so
 * "blocked" and "nothing matched" arrive looking identical. Reporting the first
 * as the second is a lie the caller cannot detect.
 */
describe("search escalation", () => {
  /** Serve a different body per SERP host, and record which hosts were tried. */
  function serpDeps(byHost: Record<string, string | Error>) {
    const tried: string[] = [];
    const deps = {
      fetchHtml: async (url: string) => {
        const host = new URL(url).host;
        tried.push(host);
        const body = byHost[host];
        if (body === undefined) throw new Error(`no stub for ${host}`);
        if (body instanceof Error) throw body;
        return body;
      },
      registry: { recordRequest: async () => undefined } as unknown as ServerDeps["registry"],
      tenantId: "local",
      version: "test",
    } as ServerDeps;
    return { deps, tried };
  }

  // A DDG interstitial: engine chrome present, result list absent.
  const DDG_BLOCKED = "<html><body>Unfortunately, bots use DuckDuckGo too. Please complete the captcha.</body></html>";
  // A Bing page with one organic result.
  const BING_OK =
    '<html><body><li class="b_algo"><h2><a href="https://www.instagram.com/roaster/">Roaster</a></h2><p>beans</p></li></body></html>';
  // A genuinely empty DDG page: no results, no challenge marker, and -- the part
  // that matters -- the engine's full chrome still present. A real zero-hit page
  // runs to kilobytes; the padding stands in for that furniture, because a body
  // too small to hold it is now itself treated as a failure.
  const DDG_EMPTY =
    "<html><body><form id=\"search_form\"></form><div>No results found for your query.</div>" +
    `<footer>${"about privacy settings help ".repeat(80)}</footer>` +
    "</body></html>";

  it("escalates past a blocked engine to one that answers", async () => {
    const { deps, tried } = serpDeps({
      "html.duckduckgo.com": DDG_BLOCKED,
      "www.bing.com": BING_OK,
    });
    const rest = buildRestFacadeDeps(deps, {});
    const out = (await rest.search("coffee", {})) as { provider: string; results: unknown[] };
    expect(out.provider).toBe("bing");
    expect(out.results).toHaveLength(1);
    expect(tried[0]).toBe("html.duckduckgo.com");
  });

  it("returns empty only after EVERY engine agrees it is empty", async () => {
    // One engine finding nothing is a weak claim. DuckDuckGo indexes
    // site:instagram.com poorly and answers zero in ~2s while Brave returns
    // twenty profiles for the same query, so stopping at the first honest zero
    // reported "no matches" for queries that had them.
    const { deps, tried } = serpDeps({
      "html.duckduckgo.com": DDG_EMPTY,
      "www.bing.com": DDG_EMPTY,
      "search.brave.com": DDG_EMPTY,
      "searx.be": DDG_EMPTY,
    });
    const rest = buildRestFacadeDeps(deps, {});
    const out = (await rest.search("asdkjhasd", {})) as { results: unknown[] };
    expect(out.results).toEqual([]);
    expect(tried.length).toBeGreaterThan(1);
  });

  it("escalates past an honest zero to an engine that has results", async () => {
    const { deps } = serpDeps({
      "html.duckduckgo.com": DDG_EMPTY,
      "www.bing.com":
        '<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?u=a1' +
        Buffer.from("https://www.instagram.com/roaster/", "utf8").toString("base64url") +
        '">t</a></h2></li>',
    });
    const rest = buildRestFacadeDeps(deps, {});
    const out = (await rest.search("coffee", {})) as { provider: string; results: unknown[] };
    expect(out.provider).toBe("bing");
    expect(out.results).toHaveLength(1);
  });

  it("throws when every engine is blocked, rather than reporting an empty result", async () => {
    const { deps } = serpDeps({
      "html.duckduckgo.com": DDG_BLOCKED,
      "www.bing.com": DDG_BLOCKED,
      "search.brave.com": DDG_BLOCKED,
      "searx.be": DDG_BLOCKED,
    });
    const rest = buildRestFacadeDeps(deps, {});
    await expect(rest.search("coffee", {})).rejects.toThrow(/no SERP provider could answer/);
  });

  it("treats an engine that will not answer as unusable and moves on", async () => {
    const { deps } = serpDeps({
      "html.duckduckgo.com": new Error("ECONNRESET"),
      "www.bing.com": BING_OK,
    });
    const rest = buildRestFacadeDeps(deps, {});
    const out = (await rest.search("coffee", {})) as { provider: string };
    expect(out.provider).toBe("bing");
  });

  it("honours an explicitly requested provider first", async () => {
    const { deps, tried } = serpDeps({ "www.bing.com": BING_OK });
    const rest = buildRestFacadeDeps(deps, {});
    await rest.search("coffee", { provider: "bing" });
    expect(tried[0]).toBe("www.bing.com");
  });
});

describe("search honours the site: operator", () => {
  function serpDeps(byHost: Record<string, string>) {
    const tried: string[] = [];
    const deps = {
      fetchHtml: async (url: string) => {
        const host = new URL(url).host;
        tried.push(host);
        const body = byHost[host];
        if (body === undefined) throw new Error(`no stub for ${host}`);
        return body;
      },
      registry: { recordRequest: async () => undefined } as unknown as ServerDeps["registry"],
      tenantId: "local",
      version: "test",
    } as ServerDeps;
    return { deps, tried };
  }

  const bingWith = (...urls: string[]) =>
    urls
      .map(
        (u) =>
          `<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?u=a1${Buffer.from(u, "utf8").toString("base64url")}">t</a></h2></li>`,
      )
      .join("");

  it("moves past an engine that ignored site: entirely", async () => {
    const { deps } = serpDeps({
      // DDG returns rows, none on the requested host -> operator ignored.
      "html.duckduckgo.com": `<a class="result__a" href="/l/?uddg=${encodeURIComponent("https://www.youtube.com/x")}">t</a>`,
      "www.bing.com": bingWith("https://www.instagram.com/roaster/"),
    });
    const rest = buildRestFacadeDeps(deps, {});
    const out = (await rest.search("coffee site:instagram.com", {})) as {
      provider: string;
      results: { url: string }[];
    };
    expect(out.provider).toBe("bing");
    expect(out.results.map((r) => r.url)).toEqual(["https://www.instagram.com/roaster/"]);
  });

  it("filters off-host rows out of an engine that partly honoured it", async () => {
    const { deps } = serpDeps({
      "html.duckduckgo.com": `<a class="result__a" href="/l/?uddg=${encodeURIComponent("https://www.instagram.com/keep/")}">t</a><a class="result__a" href="/l/?uddg=${encodeURIComponent("https://elsewhere.test/drop")}">t</a>`,
    });
    const rest = buildRestFacadeDeps(deps, {});
    const out = (await rest.search("x site:instagram.com", {})) as { results: { url: string }[] };
    expect(out.results.map((r) => r.url)).toEqual(["https://www.instagram.com/keep/"]);
  });

  it("throws when every engine ignores the operator", async () => {
    const off = `<a class="result__a" href="/l/?uddg=${encodeURIComponent("https://www.youtube.com/x")}">t</a>`;
    const { deps } = serpDeps({
      "html.duckduckgo.com": off,
      "www.bing.com": bingWith("https://www.youtube.com/x"),
      "search.brave.com": off,
      "searx.be": off,
    });
    const rest = buildRestFacadeDeps(deps, {});
    await expect(rest.search("x site:instagram.com", {})).rejects.toThrow(/no SERP provider could answer/);
  });
});

describe("search engine ordering", () => {
  function orderDeps(byHost: Record<string, string>) {
    const tried: string[] = [];
    const deps = {
      fetchHtml: async (url: string) => {
        const host = new URL(url).host;
        tried.push(host);
        const body = byHost[host];
        if (body === undefined) throw new Error(`no stub for ${host}`);
        return body;
      },
      registry: { recordRequest: async () => undefined } as unknown as ServerDeps["registry"],
      tenantId: "local",
      version: "test",
    } as ServerDeps;
    return { deps, tried };
  }

  const braveHit =
    '<div class="snippet"><a href="https://www.instagram.com/roaster/"><span>Roaster</span></a></div>';

  it("tries brave FIRST for a site: query", async () => {
    // Evidence, not preference: DuckDuckGo returns an honest zero for
    // site:instagram.com and Bing ignores the operator, so the default order
    // spends ~35s failing before reaching the engine that can answer.
    const { deps, tried } = orderDeps({ "search.brave.com": braveHit });
    const rest = buildRestFacadeDeps(deps, {});
    await rest.search("coffee site:instagram.com", {});
    expect(tried[0]).toBe("search.brave.com");
  });

  it("keeps the default order for a query with no site: operator", async () => {
    const { deps, tried } = orderDeps({
      "html.duckduckgo.com": `<a class="result__a" href="/l/?uddg=${encodeURIComponent("https://a.test/")}">t</a>`,
    });
    const rest = buildRestFacadeDeps(deps, {});
    await rest.search("plain coffee query", {});
    expect(tried[0]).toBe("html.duckduckgo.com");
  });

  it("still escalates past brave when brave itself is blocked", async () => {
    // Ordering, not restriction.
    const { deps, tried } = orderDeps({
      "search.brave.com": "<html><body>Please complete the CAPTCHA to continue</body></html>",
      "html.duckduckgo.com": `<a class="result__a" href="/l/?uddg=${encodeURIComponent("https://www.instagram.com/x/")}">t</a>`,
    });
    const rest = buildRestFacadeDeps(deps, {});
    const out = (await rest.search("coffee site:instagram.com", {})) as { provider: string };
    expect(tried[0]).toBe("search.brave.com");
    expect(out.provider).toBe("duckduckgo");
  });

  it("an explicit provider still wins over the site: preference", async () => {
    const { deps, tried } = orderDeps({
      "html.duckduckgo.com": `<a class="result__a" href="/l/?uddg=${encodeURIComponent("https://www.instagram.com/x/")}">t</a>`,
    });
    const rest = buildRestFacadeDeps(deps, {});
    await rest.search("coffee site:instagram.com", { provider: "duckduckgo" });
    expect(tried[0]).toBe("html.duckduckgo.com");
  });
});

describe("search prefers a configured SearXNG instance", () => {
  const realFetch = globalThis.fetch;

  // SearXNG is fetched via global fetch (loopback, no proxy); every other engine
  // via deps.fetchHtml (browser + proxy). Both are recorded into one `tried`
  // list so ordering can be asserted across the boundary.
  function serpDeps(byHost: Record<string, string>) {
    const tried: string[] = [];
    globalThis.fetch = (async (input: string | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const host = new URL(url).host;
      tried.push(host);
      const body = byHost[host];
      if (body === undefined) throw new Error(`no fetch stub for ${host}`);
      return { text: async () => body } as Response;
    }) as typeof fetch;
    const deps = {
      fetchHtml: async (url: string) => {
        const host = new URL(url).host;
        tried.push(host);
        const body = byHost[host];
        if (body === undefined) throw new Error(`no stub for ${host}`);
        return body;
      },
      registry: { recordRequest: async () => undefined } as unknown as ServerDeps["registry"],
      tenantId: "local",
      version: "test",
    } as ServerDeps;
    return { deps, tried };
  }

  const SEARX = "http://searx.internal:8888";
  const searxJson = JSON.stringify({
    results: [{ url: "https://www.instagram.com/roaster/", title: "Roaster", content: "beans" }],
  });

  afterEach(() => {
    delete process.env.HYPERCRAWL_SEARXNG_URL;
    globalThis.fetch = realFetch;
  });

  it("tries SearXNG FIRST when HYPERCRAWL_SEARXNG_URL is set, ahead of every public engine", async () => {
    process.env.HYPERCRAWL_SEARXNG_URL = SEARX;
    const { deps, tried } = serpDeps({ "searx.internal:8888": searxJson });
    const rest = buildRestFacadeDeps(deps, {});
    const out = (await rest.search("coffee site:instagram.com", {})) as {
      provider: string;
      results: { url: string }[];
    };
    expect(tried[0]).toBe("searx.internal:8888");
    expect(out.provider).toBe("searxng");
    expect(out.results.map((r) => r.url)).toEqual(["https://www.instagram.com/roaster/"]);
  });

  it("falls through to the public engines when SearXNG is blocked", async () => {
    process.env.HYPERCRAWL_SEARXNG_URL = SEARX;
    const { deps, tried } = serpDeps({
      // A SearXNG returning no results, and not a JSON error -> honest empty,
      // so escalation continues.
      "searx.internal:8888": JSON.stringify({ results: [] }),
      "search.brave.com":
        '<div class="snippet"><a href="https://www.instagram.com/x/"><span>x</span></a></div>',
    });
    const rest = buildRestFacadeDeps(deps, {});
    const out = (await rest.search("coffee site:instagram.com", {})) as { provider: string };
    expect(tried[0]).toBe("searx.internal:8888");
    expect(out.provider).toBe("brave");
  });

  it("does not try SearXNG at all when it is not configured", async () => {
    // No HYPERCRAWL_SEARXNG_URL. An unconfigured searxng must not be walked and
    // counted 'unavailable' on every search.
    const { deps, tried } = serpDeps({
      "html.duckduckgo.com": `<a class="result__a" href="/l/?uddg=${encodeURIComponent("https://a.test/")}">t</a>`,
    });
    const rest = buildRestFacadeDeps(deps, {});
    await rest.search("plain query", {});
    expect(tried.every((h) => !h.includes("searx"))).toBe(true);
  });
})
