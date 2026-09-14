/**
 * rest-wiring tests — the façade operation adapters over a fake ServerDeps. No
 * network: fetchHtml is stubbed, so crawl's html->markdown conversion and
 * search's fetch->parse are verified directly.
 */

import { describe, it, expect, afterEach } from "vitest";
import { buildRestFacadeDeps, REST_OPENAPI_SPEC } from "./rest-wiring.js";
import { handleRest } from "./rest-facade.js";
import type { ServerDeps } from "./index.js";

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

  it("flags every-engine-blocked rather than reporting an empty result", async () => {
    // Was a throw. Still never a bare [] -- that is the lie the caller cannot
    // detect -- but now the documented {blocked, attempts, error} shape, so the
    // REST and MCP surfaces describe a block the same way.
    const { deps } = serpDeps({
      "html.duckduckgo.com": DDG_BLOCKED,
      "www.bing.com": DDG_BLOCKED,
      "search.brave.com": DDG_BLOCKED,
      "searx.be": DDG_BLOCKED,
    });
    const rest = buildRestFacadeDeps(deps, {});
    const out = (await rest.search("coffee", {})) as { results: unknown[]; blocked?: boolean };
    expect(out.results).toEqual([]);
    expect(out.blocked).toBe(true);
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

  it("PINS an explicitly requested provider: never silently answers from another engine", async () => {
    // Reported 2026-09-14: requests naming duckduckgo and searxng both came back
    // `"provider":"bing"`. The named engine was blocked and the ladder walked on,
    // so the echo described whoever answered rather than who was asked -- a
    // caller comparing engines was silently measuring one engine.
    const { deps, tried } = serpDeps({
      "html.duckduckgo.com": DDG_BLOCKED,
      "www.bing.com": BING_OK,
    });
    const rest = buildRestFacadeDeps(deps, {});
    const out = (await rest.search("coffee", { provider: "duckduckgo" })) as {
      provider: string;
      blocked?: boolean;
    };
    expect(out.provider).toBe("duckduckgo");
    expect(out.blocked).toBe(true);
    expect(tried).toEqual(["html.duckduckgo.com"]);
  });

  it("reports an unconfigured pinned provider instead of falling through to another", async () => {
    const { deps, tried } = serpDeps({ "www.bing.com": BING_OK });
    const rest = buildRestFacadeDeps(deps, {});
    const out = (await rest.search("coffee", { provider: "searxng" })) as {
      provider: string;
      blocked?: boolean;
      error?: string;
    };
    expect(out.provider).toBe("searxng");
    expect(out.blocked).toBe(true);
    expect(out.error).toMatch(/not configured/i);
    expect(tried).toEqual([]);
  });

  it("returns the documented {blocked, attempts, error} shape when every engine is blocked", async () => {
    // Used to throw, which the façade turns into a 500 with a prose string. The
    // MCP search tool already documents {blocked, attempts, error}; REST now
    // answers in the same shape so one contract describes both surfaces.
    const { deps } = serpDeps({
      "html.duckduckgo.com": DDG_BLOCKED,
      "www.bing.com": DDG_BLOCKED,
      "search.brave.com": DDG_BLOCKED,
      "searx.be": DDG_BLOCKED,
    });
    const rest = buildRestFacadeDeps(deps, {});
    const out = (await rest.search("coffee", {})) as {
      query: string;
      results: unknown[];
      blocked?: boolean;
      attempts?: number;
      error?: string;
    };
    expect(out.query).toBe("coffee");
    expect(out.results).toEqual([]);
    expect(out.blocked).toBe(true);
    expect(out.attempts).toBeGreaterThanOrEqual(1);
    expect(out.error).toMatch(/blocked or unreachable/);
  });

  it("rejects a result set with no lexical overlap with the query rather than returning it", async () => {
    // The worst failure available: ten well-formed organic rows about something
    // else. Observed 2026-09-14 -- an ATARC/federal-agency query answered with a
    // distance calculator, another with Chinese pizza pages. results.length > 0
    // read as success and the caller could not tell it from a real answer.
    const JUNK =
      '<html><body><li class="b_algo"><h2><a href="https://calc.test/distance">Distance Calculator</a></h2>' +
      "<p>Find the driving distance between two cities</p></li></body></html>";
    const { deps, tried } = serpDeps({
      "html.duckduckgo.com": JUNK,
      "www.bing.com": JUNK,
      "search.brave.com": JUNK,
      "searx.be": JUNK,
    });
    const rest = buildRestFacadeDeps(deps, {});
    const out = (await rest.search("ATARC AI working group federal agency events", {})) as {
      results: unknown[];
      blocked?: boolean;
    };
    expect(out.results).toEqual([]);
    expect(out.blocked).toBe(true);
    // Junk is treated like a block, so the ladder keeps looking for a real answer.
    expect(tried.length).toBeGreaterThan(1);
  });

  it("still returns an on-topic result set untouched", async () => {
    const ON_TOPIC =
      '<html><body><li class="b_algo"><h2><a href="https://atarc.test/wg">ATARC AI working group</a></h2>' +
      "<p>federal agency events calendar</p></li></body></html>";
    const { deps } = serpDeps({ "html.duckduckgo.com": DDG_BLOCKED, "www.bing.com": ON_TOPIC });
    const rest = buildRestFacadeDeps(deps, {});
    const out = (await rest.search("ATARC AI working group federal agency events", {})) as {
      provider: string;
      results: unknown[];
      blocked?: boolean;
    };
    expect(out.provider).toBe("bing");
    expect(out.results).toHaveLength(1);
    expect(out.blocked).toBeUndefined();
  });

  it("retries a blocked HTML engine from the next exit when a rotation pool is configured", async () => {
    // Engines rate-limit by exit IP, so a block is a property of the exit, not
    // the query. The MCP search path already retried across the pool; REST asked
    // each engine exactly once and moved on, which is why every engine looked
    // blocked from this VM at once.
    const prev = process.env.HYPERCRAWL_PROXIES;
    process.env.HYPERCRAWL_PROXIES = "http://a.test:1,http://b.test:1";
    try {
      let ddgCalls = 0;
      const deps = {
        fetchHtml: async (url: string) => {
          if (new URL(url).host !== "html.duckduckgo.com") throw new Error("wrong engine");
          ddgCalls += 1;
          return ddgCalls === 1
            ? DDG_BLOCKED
            : '<a class="result__a" href="https://ex.test/a">Example A</a>';
        },
        registry: { recordRequest: async () => undefined } as unknown as ServerDeps["registry"],
        tenantId: "local",
        version: "test",
      } as ServerDeps;
      const rest = buildRestFacadeDeps(deps, {});
      const out = (await rest.search("coffee", { provider: "duckduckgo" })) as {
        provider: string;
        blocked?: boolean;
        attempts?: number;
      };
      expect(ddgCalls).toBeGreaterThan(1);
      expect(out.provider).toBe("duckduckgo");
    } finally {
      if (prev === undefined) delete process.env.HYPERCRAWL_PROXIES;
      else process.env.HYPERCRAWL_PROXIES = prev;
    }
  });

  it("does not retry an engine that answered honestly empty — that burns exits to rediscover nothing", async () => {
    const prev = process.env.HYPERCRAWL_PROXIES;
    process.env.HYPERCRAWL_PROXIES = "http://a.test:1,http://b.test:1";
    try {
      let ddgCalls = 0;
      const { deps } = serpDeps({
        "html.duckduckgo.com": DDG_EMPTY,
        "www.bing.com": DDG_EMPTY,
        "search.brave.com": DDG_EMPTY,
        "searx.be": DDG_EMPTY,
      });
      const wrapped = {
        ...deps,
        fetchHtml: async (url: string) => {
          if (new URL(url).host === "html.duckduckgo.com") ddgCalls += 1;
          return deps.fetchHtml(url);
        },
      } as ServerDeps;
      const rest = buildRestFacadeDeps(wrapped, {});
      await rest.search("asdkjhasd qwerty", {});
      expect(ddgCalls).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.HYPERCRAWL_PROXIES;
      else process.env.HYPERCRAWL_PROXIES = prev;
    }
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

  it("flags every-engine-ignores-the-operator as blocked", async () => {
    const off = `<a class="result__a" href="/l/?uddg=${encodeURIComponent("https://www.youtube.com/x")}">t</a>`;
    const { deps } = serpDeps({
      "html.duckduckgo.com": off,
      "www.bing.com": bingWith("https://www.youtube.com/x"),
      "search.brave.com": off,
      "searx.be": off,
    });
    const rest = buildRestFacadeDeps(deps, {});
    const out = (await rest.search("x site:instagram.com", {})) as { results: unknown[]; blocked?: boolean };
    expect(out.results).toEqual([]);
    expect(out.blocked).toBe(true);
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
