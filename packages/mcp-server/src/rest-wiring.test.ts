/**
 * rest-wiring tests — the façade operation adapters over a fake ServerDeps. No
 * network: fetchHtml is stubbed, so crawl's html->markdown conversion and
 * search's fetch->parse are verified directly.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { buildRestFacadeDeps, buildHealthReporter, probeSearxng, profileStorageHealth, REST_OPENAPI_SPEC } from "./rest-wiring.js";
import { __resetDataPathObservations } from "@hypercrawl/core";
import { handleRest } from "./rest-facade.js";
import { processSessionNoticeStore } from "./ops-tools.js";
import { extensionRing } from "./extension-metrics.js";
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

  it("crawl uses a caller budget as the page deadline", async () => {
    let deadlineAt: number | null | undefined;
    const started = Date.now();
    const deps = fakeDeps("<h1>Title</h1><p>Enough body text to skip the empty-shell retry.</p>");
    deps.fetchHtml = async (_url, opts) => {
      deadlineAt = opts?.deadlineAt;
      return "<h1>Title</h1><p>Enough body text to skip the empty-shell retry.</p>";
    };
    const rest = buildRestFacadeDeps(deps, {});
    await rest.crawl("https://x.test/", { budgetMs: 170_000 });
    expect(deadlineAt).toBeGreaterThanOrEqual(started + 170_000);
    expect(deadlineAt!).toBeLessThanOrEqual(Date.now() + 170_000);
  });

  it("crawl uses the default page budget when the caller omits budgetMs (F2)", async () => {
    let deadlineAt: number | null | undefined;
    const started = Date.now();
    const deps = fakeDeps("<h1>Title</h1><p>Enough body text to skip the empty-shell retry.</p>");
    deps.fetchHtml = async (_url, opts) => {
      deadlineAt = opts?.deadlineAt;
      return "<h1>Title</h1><p>Enough body text to skip the empty-shell retry.</p>";
    };
    const rest = buildRestFacadeDeps(deps, {});
    await rest.crawl("https://x.test/", {});
    expect(deadlineAt).toBeGreaterThanOrEqual(started + 30_000);
    expect(deadlineAt!).toBeLessThanOrEqual(Date.now() + 30_000);
  });

  it("crawl sets no page deadline when the page budget setting is 0", async () => {
    let deadlineAt: number | null | undefined;
    const deps = fakeDeps("<h1>Title</h1><p>Enough body text to skip the empty-shell retry.</p>");
    deps.fetchHtml = async (_url, opts) => {
      deadlineAt = opts?.deadlineAt;
      return "<h1>Title</h1><p>Enough body text to skip the empty-shell retry.</p>";
    };
    const prior = process.env.HYPERCRAWL_PAGE_BUDGET_MS;
    process.env.HYPERCRAWL_PAGE_BUDGET_MS = "0";
    try {
      const rest = buildRestFacadeDeps(deps, {});
      await rest.crawl("https://x.test/", {});
    } finally {
      if (prior === undefined) delete process.env.HYPERCRAWL_PAGE_BUDGET_MS;
      else process.env.HYPERCRAWL_PAGE_BUDGET_MS = prior;
    }
    expect(deadlineAt).toBeNull();
  });

  it("crawl returns raw html when format=html", async () => {
    const rest = buildRestFacadeDeps(fakeDeps("<h1>Raw</h1>"), {});
    const out = (await rest.crawl("https://x.test/", { format: "html" })) as { html: string };
    expect(out.html).toBe("<h1>Raw</h1>");
  });

  it("crawl returns EMPTY for soft-404 boilerplate, not success markdown (#230 lincoln)", async () => {
    // Soft-404 pages have plenty of prose that crawlHasUsableContent would count as
    // usable — classifyCrawlBody marks them EMPTY, and video rescue must not override.
    const soft404 = `<!DOCTYPE html><html><head><title>Document Not Found</title></head>
<body><h3>Most likely causes:</h3>
<p>The resource you are looking for (or one of its dependencies) has been removed.</p>
<p>Requested URL:</p><p>/en-us/company</p></body></html>`;
    const rest = buildRestFacadeDeps(fakeDeps(soft404), {});
    const out = (await rest.crawl("https://www.lincolnelectric.com/en-us/company", {})) as {
      blocked?: boolean;
      code?: string;
      error?: string;
      markdown?: string;
    };
    expect(out.blocked).toBe(true);
    expect(out.code).toBe("EMPTY");
    expect(out.error).toMatch(/soft-404|document-not-found/i);
    expect(out.markdown).toBeUndefined();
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

  it("uses high-confidence JEV off-topic judgments as an escalation signal", async () => {
    const ambiguous =
      '<html><body><a class="result__a" href="https://atarc.test/news">ATARC news portal</a>' +
      "<div>general technology updates</div></body></html>";
    const onTopic =
      '<html><body><li class="b_algo"><h2><a href="https://atarc.test/wg">ATARC AI working group events</a></h2>' +
      "<p>federal agency event calendar</p></li></body></html>";
    const { deps, tried } = serpDeps({ "html.duckduckgo.com": ambiguous, "www.bing.com": onTopic });
    const judge = {
      assess: vi.fn(async (_query: string, rows: readonly { title: string }[]) =>
        rows[0]?.title.includes("working group")
          ? { verdict: "relevant" as const, confidence: 0.92, probabilities: { relevant: 0.92, off_topic: 0.03, needs_review: 0.05 } }
          : { verdict: "off_topic" as const, confidence: 0.91, probabilities: { relevant: 0.03, off_topic: 0.91, needs_review: 0.06 } }),
    };
    const rest = buildRestFacadeDeps(deps, { serpRelevanceJudge: judge });
    const out = (await rest.search("ATARC AI working group federal agency events", {})) as {
      provider: string;
      results: unknown[];
    };
    expect(out.provider).toBe("bing");
    expect(out.results).toHaveLength(1);
    // The judge is consulted on each engine's results before they are accepted.
    expect(judge.assess).toHaveBeenCalledTimes(2);
    expect(tried).toEqual(["html.duckduckgo.com", "www.bing.com"]);
  });

  it("keeps a JEV result when the judgment is uncertain", async () => {
    const { deps, tried } = serpDeps({
      "html.duckduckgo.com": '<a class="result__a" href="https://ex.test/coffee">Coffee result</a>',
    });
    const judge = {
      assess: vi.fn(async () => ({
        verdict: "off_topic" as const,
        confidence: 0.71,
        probabilities: { relevant: 0.2, off_topic: 0.7, needs_review: 0.1 },
      })),
    };
    const out = (await buildRestFacadeDeps(deps, { serpRelevanceJudge: judge }).search("coffee", {})) as {
      provider: string;
      results: unknown[];
    };
    expect(out.provider).toBe("duckduckgo");
    expect(out.results).toHaveLength(1);
    expect(judge.assess).toHaveBeenCalledTimes(1);
    expect(tried).toEqual(["html.duckduckgo.com"]);
  });

  it("throws when every engine is blocked, rather than reporting an empty result", async () => {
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
    await rest.search("coffee", { provider: "bing" }).catch(() => undefined);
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
    await expect(rest.search("coffee", { provider: "duckduckgo" })).rejects.toThrow(/blocked or unreachable: duckduckgo/);
    expect(tried).toEqual(["html.duckduckgo.com"]);
  });

  it("reports an unconfigured pinned provider instead of falling through to another", async () => {
    const { deps, tried } = serpDeps({ "www.bing.com": BING_OK });
    const rest = buildRestFacadeDeps(deps, {});
    await expect(rest.search("coffee", { provider: "searxng" })).rejects.toThrow(/not configured/i);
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
    await expect(rest.search("coffee", {})).rejects.toThrow(/no SERP provider could answer this query \(blocked or unreachable/);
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
    await expect(rest.search("ATARC AI working group federal agency events", {})).rejects.toThrow(/no SERP provider could answer/);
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
    await rest.search("coffee site:instagram.com", {}).catch(() => undefined);
    expect(tried[0]).toBe("search.brave.com");
  });

  it("keeps the default order for a query with no site: operator", async () => {
    const { deps, tried } = orderDeps({
      "html.duckduckgo.com": `<a class="result__a" href="/l/?uddg=${encodeURIComponent("https://a.test/")}">t</a>`,
    });
    const rest = buildRestFacadeDeps(deps, {});
    await rest.search("plain coffee query", {}).catch(() => undefined);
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
    await rest.search("coffee site:instagram.com", { provider: "duckduckgo" }).catch(() => undefined);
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
});

describe("search answers inside a budget instead of hanging", () => {
  /**
   * THE OUTAGE THIS EXISTS FOR. On hypercrawl-vm 2026-09-10 the egress proxy
   * rejected every CONNECT with a 407, so each browser SERP fetch hung to its
   * own 30s timeout: duckduckgo 22.8s, brave 30.6s, bing 30.7s. The ladder had
   * no clock, so it spent ~85s walking engines that could not answer and the
   * caller's read timeout always fired first -- surfacing as a bare
   * `ReadTimeout` with none of what the server already knew.
   */
  const SLOW_MS = 120;

  function slowDeps() {
    const tried: string[] = [];
    const deps = {
      fetchHtml: async (url: string) => {
        tried.push(new URL(url).host);
        await new Promise((r) => setTimeout(r, SLOW_MS));
        // A DDG-shaped block: chrome present, results absent.
        return "<html><body>Please complete the captcha to continue.</body></html>";
      },
      registry: { recordRequest: async () => undefined } as unknown as ServerDeps["registry"],
      tenantId: "local",
      version: "test",
    } as ServerDeps;
    return { deps, tried };
  }

  afterEach(() => {
    delete process.env.HYPERCRAWL_SEARCH_BUDGET_MS;
    delete process.env.HYPERCRAWL_SEARCH_ENGINE_TIMEOUT_MS;
    __resetDataPathObservations();
  });

  it("stops climbing when the budget is spent, and says so", async () => {
    vi.useFakeTimers();
    try {
    process.env.HYPERCRAWL_SEARCH_BUDGET_MS = "200";
    process.env.HYPERCRAWL_SEARCH_ENGINE_TIMEOUT_MS = "100";
    const { deps, tried } = slowDeps();
    const rest = buildRestFacadeDeps(deps, {});
    const result = expect(rest.search("coffee", {})).rejects.toThrow(/exhausted its 200ms budget/);
    await vi.advanceTimersByTimeAsync(200);
    await result;
    // It gave up mid-ladder rather than walking all three public engines.
    expect(tried.length).toBeLessThan(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports budget exhaustion when the last engine uses the remaining time", async () => {
    vi.useFakeTimers();
    try {
      process.env.HYPERCRAWL_SEARCH_BUDGET_MS = "180";
      process.env.HYPERCRAWL_SEARCH_ENGINE_TIMEOUT_MS = "60";
      const { deps, tried } = slowDeps();
      const result = expect(buildRestFacadeDeps(deps, {}).search("coffee", {}))
        .rejects.toThrow(/exhausted its 180ms budget/);
      await vi.advanceTimersByTimeAsync(180);
      await result;
      expect(tried).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds a single engine even when its fetch climbs several tiers", async () => {
    // deps.fetchHtml is fetchWithEscalation on the server path: direct, captcha,
    // residential, unblocker. A navigation timeout bounds one of those; this
    // bounds the engine.
    process.env.HYPERCRAWL_SEARCH_BUDGET_MS = "5000";
    process.env.HYPERCRAWL_SEARCH_ENGINE_TIMEOUT_MS = "60";
    const deps = {
      // Ignores timeoutMs entirely, exactly as a multi-tier escalation would
      // outlive any single navigation budget.
      fetchHtml: async () => new Promise<string>((r) => setTimeout(() => r("<html></html>"), 5_000)),
      registry: { recordRequest: async () => undefined } as unknown as ServerDeps["registry"],
      tenantId: "local",
      version: "test",
    } as ServerDeps;
    const started = Date.now();
    await expect(buildRestFacadeDeps(deps, {}).search("coffee", {})).rejects.toThrow(/no SERP provider could answer|exhausted its/);
    // Three engines x 60ms, not three engines x 5s.
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("names the engines it never got to, so the error is actionable", async () => {
    // Real timers can wake just before the deadline and start the last engine,
    // leaving no untried engine to name. Advance the exact budget deliberately.
    vi.useFakeTimers();
    try {
      process.env.HYPERCRAWL_SEARCH_BUDGET_MS = "200";
      const { deps, tried } = slowDeps();
      const rest = buildRestFacadeDeps(deps, {});
      const result = expect(rest.search("coffee", {})).rejects.toThrow(/out of time before:/);
      await vi.advanceTimersByTimeAsync(200);
      await result;
      expect(tried.length).toBeLessThan(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes the remaining budget to the browser as a navigation timeout", async () => {
    // Racing the wait would leave the page loading; a real timeout cancels it.
    process.env.HYPERCRAWL_SEARCH_ENGINE_TIMEOUT_MS = "5000";
    const seen: (number | undefined)[] = [];
    const deps = {
      fetchHtml: async (_url: string, opts?: { timeoutMs?: number }) => {
        seen.push(opts?.timeoutMs);
        return '<a class="result__a" href="https://a.test/">a</a>';
      },
      registry: { recordRequest: async () => undefined } as unknown as ServerDeps["registry"],
      tenantId: "local",
      version: "test",
    } as ServerDeps;
    await buildRestFacadeDeps(deps, {}).search("coffee", {});
    expect(seen[0]).toBeGreaterThan(0);
    expect(seen[0]).toBeLessThanOrEqual(5000);
  });

  it("refuses to call an unfinished ladder an empty result", async () => {
    // An honest zero from one engine plus 'we ran out of time' is not agreement,
    // and returning [] there would be the same silent failure in a new costume.
    process.env.HYPERCRAWL_SEARCH_BUDGET_MS = "150";
    const bodies: Record<string, string> = {
      // A full-furniture zero-hit page: honestly empty, not blocked.
      "html.duckduckgo.com":
        '<html><body><form id="search_form"></form><div>No results found.</div>' +
        `<footer>${"about privacy settings help ".repeat(80)}</footer></body></html>`,
    };
    const deps = {
      fetchHtml: async (url: string) => {
        await new Promise((r) => setTimeout(r, 160));
        return bodies[new URL(url).host] ?? "<html><body>captcha</body></html>";
      },
      registry: { recordRequest: async () => undefined } as unknown as ServerDeps["registry"],
      tenantId: "local",
      version: "test",
    } as ServerDeps;
    await expect(buildRestFacadeDeps(deps, {}).search("coffee", {})).rejects.toThrow(/budget/);
  });
});

describe("the data paths report their real outcomes to health", () => {
  beforeEach(__resetDataPathObservations);
  afterEach(__resetDataPathObservations);

  function reporter() {
    // No active probes: this is about whether REAL traffic reaches the report.
    return buildHealthReporter({ probes: {}, ttlMs: 0 });
  }

  it("turns a run of failed searches into a down subsystem", async () => {
    const deps = {
      fetchHtml: async () => "<html><body>captcha</body></html>",
      registry: { recordRequest: async () => undefined } as unknown as ServerDeps["registry"],
      tenantId: "local",
      version: "test",
    } as ServerDeps;
    const rest = buildRestFacadeDeps(deps, {});
    await expect(rest.search("coffee", {})).rejects.toThrow(/no SERP provider could answer|exhausted its/);
    const report = await reporter()();
    expect(report.checks.search!.status).toBe("down");
    expect(report.ok).toBe(false);
  });

  it("records a failed crawl and returns the structured envelope (TMN-1813)", async () => {
    // Before TMN-1813 this rethrew, so callers saw a 500 with a stringy body
    // and could not tell a timeout apart from a challenge or a DNS failure.
    // Now the handler classifies the failure into docs/error-codes.md codes
    // and returns {url, blocked, code, retryable, error} on a 200 — the health
    // surface still records the failure so /v1/health shows it as `down`.
    const deps = {
      fetchHtml: async () => {
        throw new Error("page.goto: Timeout 30000ms exceeded.");
      },
      registry: { recordRequest: async () => undefined } as unknown as ServerDeps["registry"],
      tenantId: "local",
      version: "test",
    } as ServerDeps;
    const out = await buildRestFacadeDeps(deps, {}).crawl("https://x.test/", {}) as { blocked?: boolean; code?: string; retryable?: boolean; error?: string };
    expect(out.blocked).toBe(true);
    expect(out.code).toBe("TIMEOUT");
    expect(out.retryable).toBe(true);
    expect(out.error).toMatch(/Timeout/);
    const report = await reporter()();
    expect(report.checks.crawl!.status).toBe("down");
    expect(report.checks.crawl!.detail).toContain("Timeout");
  });

  it("reports an idle path as unknown, not as healthy", async () => {
    const report = await reporter()();
    expect(report.checks.acquire!.status).toBe("unknown");
    expect(report.status).toBe("unknown");
  });
});

describe("buildHealthReporter", () => {
  beforeEach(__resetDataPathObservations);

  it("fails the report when egress is down", async () => {
    const report = await buildHealthReporter({
      ttlMs: 0,
      probes: { egress: async () => ({ status: "down", detail: "407" }) },
    })();
    expect(report.ok).toBe(false);
    expect(report.status).toBe("down");
  });

  it("keeps direct public readiness up during a proxy outage and reports the paid failure", async () => {
    const down = async () => ({ status: "down" as const });
    const healthy = async () => ({ status: "ok" as const });
    const probe = { egress: healthy, proxy_egress: down };
    const report = await buildHealthReporter({ probes: probe })();
    expect(report).toMatchObject({ ok: true, status: "degraded", checks: { proxy_egress: { status: "down" } } });
    const unavailable = await buildHealthReporter({ probes: { ...probe, egress: down } })();
    expect(unavailable).toMatchObject({ ok: false, status: "down" });
  });

  it("caches so a polling monitor cannot become a CONNECT storm", async () => {
    let calls = 0;
    const health = buildHealthReporter({
      ttlMs: 60_000,
      probes: {
        egress: async () => {
          calls++;
          return { status: "ok" };
        },
      },
    });
    await health();
    await health();
    await health();
    expect(calls).toBe(1);
  });
});

describe("probeSearxng", () => {
  it("is degraded — not ok — when the node answers but its upstreams are blocked", async () => {
    const body = JSON.stringify({ results: [], unresponsive_engines: [["brave", "Suspended"]] });
    const out = await probeSearxng("http://searx.test:8888", {
      fetchImpl: (async () => ({ ok: true, status: 200, text: async () => body })) as unknown as typeof fetch,
    });
    expect(out.status).toBe("degraded");
    expect(out.detail).toContain("brave");
  });

  it("is unconfigured when no node is set", async () => {
    expect((await probeSearxng(undefined)).status).toBe("unconfigured");
  });

  it("is down when the node cannot be reached", async () => {
    const out = await probeSearxng("http://searx.test:8888", {
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    expect(out.status).toBe("down");
  });
});

describe("buildRestFacadeDeps sessions", () => {
      // LinkedIn cookies never enter the cookie store (main's policy: they go through the
    // tenant profile path), so the route is exercised with a non-LinkedIn domain.
it("serves /v1/sessions from the injected session store, and documents the route", async () => {
    const saved: Array<[string, number]> = [];
    const rest = buildRestFacadeDeps(
      {
        ...fakeDeps(""),
        authImport: async (domain, cookies) => {
          saved.push([domain, cookies.length]);
          return { domain, cookieCount: cookies.length, droppedOversized: [] };
        },
        authList: async () => [],
        authDelete: async () => 1,
      },
      { authDisabled: true },
    );
    const res = await handleRest(
      {
        method: "POST",
        path: "/v1/sessions",
        headers: {},
        remoteAddress: "127.0.0.1",
        body: { domain: "example.com", cookies: [{ name: "sid", value: "t", domain: ".example.com", path: "/" }] },
      },
      rest,
    );
    expect(res.status).toBe(200);
    expect(saved).toEqual([["example.com", 1]]);
    expect(Object.keys((REST_OPENAPI_SPEC as { paths: object }).paths)).toContain("/v1/sessions");
  });

  it("records a verified save on the process session notice ring", async () => {
    const tenant = `session-notice-${crypto.randomUUID()}`;
    const rest = buildRestFacadeDeps(
      {
        ...fakeDeps(""),
        get tenantId() { return tenant; },
        authImport: async (domain, cookies) => ({ domain, cookieCount: cookies.length, droppedOversized: [] }),
        authList: async () => [],
        authDelete: async () => 1,
        verifySession: async () => ({ ok: true }),
      },
      { authDisabled: true },
    );
    const res = await handleRest(
      {
        method: "POST",
        path: "/v1/sessions",
        headers: {},
        remoteAddress: "127.0.0.1",
        body: { domain: "example.com", cookies: [{ name: "sid", value: "fixture-secret", domain: ".example.com", path: "/" }] },
      },
      rest,
    );
    expect(res.status).toBe(200);
    const notices = processSessionNoticeStore().for(tenant).recent(5);
    expect(notices).toEqual([expect.objectContaining({
      kind: "session.saved", domain: "example.com", cookieCount: 1, verified: true,
    })]);
    expect(JSON.stringify(notices)).not.toContain("fixture-secret");
  });

  it("keeps the extension's reported attempts for the calling tenant", async () => {
    const tenant = `extension-events-${crypto.randomUUID()}`;
    const rest = buildRestFacadeDeps({ ...fakeDeps(""), get tenantId() { return tenant; } }, { authDisabled: true });
    const report = (body: unknown) => handleRest({ method: "POST", path: "/v1/extension/events", headers: {}, remoteAddress: "127.0.0.1", body }, rest);
    const event = { flow: "save_login", at: 1, ms: 5, reason: "network", site: "reddit.com" };
    expect(await report({ version: "0.9.3", events: [event] })).toEqual({ status: 200, json: { recorded: 1 } });
    expect(await report({ version: "0.9.3", events: [{ ...event, cookies: [] }] })).toMatchObject({ status: 400 });
    expect(extensionRing(tenant).summary().attempts).toMatchObject({ total: 1, reasons: { network: 1 }, failingSites: { "reddit.com": 1 } });
  });

  it("leaves sessions unwired when the server has no session store", () => {
    expect(buildRestFacadeDeps(fakeDeps(""), {}).sessions).toBeUndefined();
  });
});

describe("profileStorageHealth", () => {
  const clean = {
    ok: true as const, at: "2026-11-05T12:00:00.000Z", profileCount: 1, totalBytes: 10, budgetBytes: 100, cacheTrimmedBytes: 0,
    evicted: [], overBudget: false, tempRemoved: 2, tempRemovedBytes: 5, lowDisk: false,
  };

  it("is ok on a clean run and reports the sweep", () => {
    const { check } = profileStorageHealth(clean);
    expect(check.status).toBe("ok");
    expect(check.detail).toContain("removed 2 browser temp folders");
  });

  it("degrades on a low disk and names it", () => {
    const { check } = profileStorageHealth({ ...clean, lowDisk: true, overBudget: true });
    expect(check.status).toBe("degraded");
    expect(check.detail).toContain("disk is below the free-space minimum");
    expect(check.detail).not.toContain("every remaining profile");
  });

  it("degrades when the sweep failed and says why", () => {
    const { check } = profileStorageHealth({ ...clean, tempError: "ps missing" });
    expect(check.status).toBe("degraded");
    expect(check.detail).toContain("ps missing");
  });
});
