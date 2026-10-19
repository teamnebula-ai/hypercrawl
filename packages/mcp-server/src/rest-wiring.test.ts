/**
 * rest-wiring tests — the façade operation adapters over a fake ServerDeps. No
 * network: fetchHtml is stubbed, so crawl's html->markdown conversion and
 * search's fetch->parse are verified directly.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
// Keep anonymous transport deterministic; individual tests supply its response.
vi.mock("./public-fetch.js", async original => ({
  ...await original<typeof import("./public-fetch.js")>(),
  fetchPublicText: vi.fn(async () => { throw new Error("anonymous transport unavailable"); }),
}));
import { buildRestFacadeDeps, buildHealthReporter, probeSearxng, REST_OPENAPI_SPEC } from "./rest-wiring.js";
import { __resetDataPathObservations, getSerpProvider } from "@hypercrawl/core";
import { tryPublicSerp } from "./public-serp.js";
import { handleRest } from "./rest-facade.js";
import type { ServerDeps } from "./index.js";
import { mapProfile } from "@hypercrawl/platforms";
import { fetchPublicText } from "./public-fetch.js";
import { InstagramReadError } from "./instagram-discovery.js";
import { noteCapture } from "./account-capture.js";
afterEach(() => { vi.mocked(fetchPublicText).mockReset().mockRejectedValue(new Error("anonymous transport unavailable")); });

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
  it("recovers a missing publisher topic before the REST cap with one extra SearXNG read", async () => {
    const query = "Internet Assigned Numbers Authority example domains";
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "https://sx.test");
    const upstream = vi.fn<(url: string) => Promise<Response>>();
    upstream.mockImplementationOnce(async () => new Response(JSON.stringify({ results: [
      { title: "Root Zone Database - Internet Assigned Numbers Authority", url: "https://www.iana.org/domains/root/db" },
      { title: "IANA-managed Reserved Domains", url: "https://www.iana.org/domains/reserved", content: "Example domains maintained for documentation." },
    ] }))).mockResolvedValueOnce(new Response(JSON.stringify({ results: [
      { title: "Example Domains", url: "https://www.iana.org/help/example-domains" },
    ] })));
    vi.stubGlobal("fetch", upstream);
    const deps = fakeDeps(""); deps.fetchHtml = vi.fn(async () => { throw new Error("browser must not run"); });
    try {
      const result = await buildRestFacadeDeps(deps, {}).search(query, { maxResults: 1, cache: false }) as { query: string; results: Array<{ url: string }>; providerAttempts: Array<{ purpose?: string }> };
      expect(result.results[0]!.url).toBe("https://www.iana.org/help/example-domains");
      expect(result.query).toBe(query);
      expect(upstream).toHaveBeenCalledTimes(2);
      expect(fetchPublicText).not.toHaveBeenCalled();
      expect(new URL(upstream.mock.calls[1]![0]).searchParams.get("q")).toBe("site:iana.org example domains");
      expect(result.providerAttempts.map(attempt => attempt.purpose)).toEqual([undefined, "topic_recovery"]);
      expect(deps.fetchHtml).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });
  it.each([1, 5])("ranks the IANA source ahead of lexical mentions before REST cap %s", async maxResults => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "https://sx.test");
    const fetcher = vi.fn(async (_url: string) => new Response(JSON.stringify({ results: [
      { title: "IANA Time Zones Database", url: "https://datetime.app/iana-timezones", content: "Browse IANA time zones." },
      { title: "IANA.Network - Home", url: "https://www.iana.network/", content: "Innovation Across Nucleic Acids (IANA) network." },
      { title: "Internet Assigned Numbers Authority", url: "https://www.iana.org/", content: "IANA coordinates Internet protocol resources." },
    ] })));
    vi.stubGlobal("fetch", fetcher);
    try {
      const result = await buildRestFacadeDeps(fakeDeps(""), {}).search("IANA", { maxResults, cache: false }) as {
        query: string; results: Array<{ url: string }>;
      };
      expect(result.results[0]!.url).toBe("https://www.iana.org/");
      expect(result.results).toHaveLength(Math.min(3, maxResults));
      expect(result.query).toBe("IANA");
      expect(new URL(fetcher.mock.calls[0]![0] as string).searchParams.get("q")).toBe("IANA");
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });
  it("does not launch a browser after anonymous work has exhausted the provider slice", async () => {
    vi.stubEnv("HYPERCRAWL_SEARCH_ENGINE_TIMEOUT_MS", "400");
    vi.stubEnv("HYPERCRAWL_SEARCH_BUDGET_MS", "1200");
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "");
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.mocked(fetchPublicText).mockImplementation(async () => { now += 500; throw new Error("late response"); });
    const deps = fakeDeps("");
    deps.fetchHtml = vi.fn(async () => { throw new Error("unavailable"); });
    try {
      await expect(buildRestFacadeDeps(deps, {}).search("site:iana.org example domains", { provider: "bing", cache: false }))
        .rejects.toThrow("no SERP provider");
      expect(vi.mocked(deps.fetchHtml).mock.calls.some(([url]) => new URL(url).hostname === "www.bing.com")).toBe(false);
    } finally { clock.mockRestore(); vi.unstubAllEnvs(); }
  });

  it("filters short-query junk before applying the requested result cap", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "https://sx.test");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ results: [
      { title: "Today's weather", url: "https://weather.test/" },
      { title: "IANA — Internet Assigned Numbers Authority", url: "https://www.iana.org/" },
    ] }))));
    try {
      const result = await buildRestFacadeDeps(fakeDeps(""), {}).search("IANA", { maxResults: 1, cache: false });
      expect(result).toMatchObject({ query: "IANA", results: [{ url: "https://www.iana.org/" }] });
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });

  it("recovers an ignored site query through anonymous RSS without a browser", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "https://sx.test");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ results: [
      { title: "Example domains", url: "https://offsite.test/" },
    ] }))));
    vi.mocked(fetchPublicText).mockResolvedValueOnce('<rss><channel><item><link>https://www.iana.org/help/example-domains</link><title>Example Domains</title></item></channel></rss>');
    const deps = fakeDeps(""); deps.fetchHtml = vi.fn(async () => { throw new Error("browser must not run"); });
    const query = "site:iana.org example domains";
    try {
      const result = await buildRestFacadeDeps(deps, {}).search(query, { provider: "searxng", cache: false });
      expect(result).toMatchObject({ query, provider: "bing", results: [{ url: "https://www.iana.org/help/example-domains" }] });
      expect(new URL(vi.mocked(fetchPublicText).mock.calls.at(-1)![0]).searchParams.get("q")).toBe(query);
      expect(deps.fetchHtml).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });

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
    const ddg = `<a class="result__a" href="https://ex.com/a">Hello Example A</a>`;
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

  it("filters single-identifier junk and caps after relevance ranking", async () => {
    const generic = `<div class="result"><a class="result__a" href="https://loveholidays.com/">loveholidays holidays</a></div>`;
    const topical = Array.from({ length: 3 }, (_, i) =>
      `<div class="result"><a class="result__a" href="https://deploy.live/article-${i}">M5 Max flight ${i}</a>` +
      `<a class="result__snippet">A loveholidays engineer ran a local model offline</a></div>`,
    ).join("");
    const rest = buildRestFacadeDeps(fakeDeps(generic + topical), {});
    const out = await rest.search("loveholidays M5 Max flight", { provider: "duckduckgo", maxResults: 2 }) as {
      results: Array<{ url: string }>;
    };
    expect(out.results).toHaveLength(2);
    expect(out.results.every((row) => row.url.startsWith("https://deploy.live/"))).toBe(true);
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

describe("instagramDiscover failures and login state", () => {
  const url = "https://www.instagram.com/americatechinc/";
  const record = { platform: "instagram", records: [{ id: "1", fields: { username: "americatechinc" } }] };

  it("turns a thrown read into a coded InstagramReadError without leaking the raw message", async () => {
    platformMocks.platformFetch.mockRejectedValueOnce(new Error("navigation timeout via http://u:secret@proxy:1"));
    const err = await buildRestFacadeDeps(fakeDeps(""), {}).instagramDiscover(url, { searchTerms: [], limit: 1 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InstagramReadError);
    expect(err).toMatchObject({ code: "TIMEOUT", retryable: true });
    expect((err as Error).message).not.toContain("secret");
  });

  it("says PROFILE_UNAVAILABLE when the read returns no record", async () => {
    platformMocks.platformFetch.mockResolvedValueOnce(null);
    await expect(buildRestFacadeDeps(fakeDeps(""), {}).instagramDiscover(url, { searchTerms: [], limit: 1 }))
      .rejects.toMatchObject({ code: "PROFILE_UNAVAILABLE", retryable: true });
  });

  it("marks a read with no pooled account as authenticated: false", async () => {
    platformMocks.platformFetch.mockResolvedValueOnce(record);
    const out = await buildRestFacadeDeps(fakeDeps(""), {}).instagramDiscover(url, { searchTerms: [], limit: 1 });
    expect(out.authenticated).toBe(false);
  });

  it("marks a read that ran as a pooled account as authenticated: true", async () => {
    platformMocks.platformFetch.mockImplementationOnce(async () => { noteCapture("account"); return record; });
    const out = await buildRestFacadeDeps(fakeDeps(""), {}).instagramDiscover(url, { searchTerms: [], limit: 1 });
    expect(out.authenticated).toBe(true);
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
    '<html><body><li class="b_algo"><h2><a href="https://www.instagram.com/roaster/">Coffee Roaster</a></h2><p>beans</p></li></body></html>';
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
        '">Coffee</a></h2></li>',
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
    // The judge is consulted on the first engine's results; the second engine's
    // results are accepted without a second judgment (matches main's search flow).
    expect(judge.assess).toHaveBeenCalledTimes(1);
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
          `<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?u=a1${Buffer.from(u, "utf8").toString("base64url")}">Coffee</a></h2></li>`,
      )
      .join("");

  it("moves past an engine that ignored site: entirely", async () => {
    const { deps } = serpDeps({
      // DDG returns rows, none on the requested host -> operator ignored.
      "html.duckduckgo.com": `<a class="result__a" href="/l/?uddg=${encodeURIComponent("https://www.youtube.com/x")}">Coffee</a>`,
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
      "html.duckduckgo.com": `<a class="result__a" href="/l/?uddg=${encodeURIComponent("https://www.instagram.com/keep/")}">Coffee</a><a class="result__a" href="/l/?uddg=${encodeURIComponent("https://elsewhere.test/drop")}">Coffee</a>`,
    });
    const rest = buildRestFacadeDeps(deps, {});
    const out = (await rest.search("x site:instagram.com", {})) as { results: { url: string }[] };
    expect(out.results.map((r) => r.url)).toEqual(["https://www.instagram.com/keep/"]);
  });

  it("throws when every engine ignores the operator", async () => {
    const off = `<a class="result__a" href="/l/?uddg=${encodeURIComponent("https://www.youtube.com/x")}">Coffee</a>`;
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
    '<div class="snippet"><a href="https://www.instagram.com/roaster/"><span>Coffee Roaster</span></a></div>';

  it("tries Bing with its anonymous endpoint before other providers for a site query", async () => {
    const { deps, tried } = orderDeps({ "search.brave.com": braveHit });
    const rest = buildRestFacadeDeps(deps, {});
    await rest.search("coffee site:instagram.com", {});
    expect(tried[0]).toBe("www.bing.com");
  });

  it("keeps the default order for a query with no site: operator", async () => {
    const { deps, tried } = orderDeps({
      "html.duckduckgo.com": `<a class="result__a" href="/l/?uddg=${encodeURIComponent("https://a.test/")}">Coffee</a>`,
    });
    const rest = buildRestFacadeDeps(deps, {});
    await rest.search("plain coffee query", {});
    expect(tried[0]).toBe("html.duckduckgo.com");
  });

  it("still escalates past brave when brave itself is blocked", async () => {
    // Ordering, not restriction.
    const { deps, tried } = orderDeps({
      "search.brave.com": "<html><body>Please complete the CAPTCHA to continue</body></html>",
      "html.duckduckgo.com": `<a class="result__a" href="/l/?uddg=${encodeURIComponent("https://www.instagram.com/x/")}">Coffee</a>`,
    });
    const rest = buildRestFacadeDeps(deps, {});
    const out = (await rest.search("coffee site:instagram.com", { provider: "brave" })) as { provider: string };
    expect(tried[0]).toBe("search.brave.com");
    expect(out.provider).toBe("duckduckgo");
  });

  it("an explicit provider still wins over the site: preference", async () => {
    const { deps, tried } = orderDeps({
      "html.duckduckgo.com": `<a class="result__a" href="/l/?uddg=${encodeURIComponent("https://www.instagram.com/x/")}">Coffee</a>`,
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
    results: [{ url: "https://www.instagram.com/roaster/", title: "Coffee Roaster", content: "beans" }],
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
        '<div class="snippet"><a href="https://www.instagram.com/x/"><span>Coffee</span></a></div>',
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
      "html.duckduckgo.com": `<a class="result__a" href="/l/?uddg=${encodeURIComponent("https://a.test/")}">Coffee</a>`,
    });
    const rest = buildRestFacadeDeps(deps, {});
    await rest.search("coffee", {});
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
    await expect(buildRestFacadeDeps(deps, {}).search("coffee", {})).rejects.toThrow();
    // Three engines x 60ms, not three engines x 5s.
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("names the engines it never got to, so the error is actionable", async () => {
    process.env.HYPERCRAWL_SEARCH_BUDGET_MS = "200";
    const { deps } = slowDeps();
    const rest = buildRestFacadeDeps(deps, {});
    await expect(rest.search("coffee", {})).rejects.toThrow(/out of time before:/);
  });

  it("passes the remaining budget to the browser as a navigation timeout", async () => {
    // Racing the wait would leave the page loading; a real timeout cancels it.
    process.env.HYPERCRAWL_SEARCH_ENGINE_TIMEOUT_MS = "5000";
    const seen: (number | undefined)[] = [];
    const deps = {
      fetchHtml: async (_url: string, opts?: { timeoutMs?: number }) => {
        seen.push(opts?.timeoutMs);
        return '<a class="result__a" href="https://a.test/">Coffee</a>';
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
    await expect(rest.search("coffee", {})).rejects.toThrow();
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

  it("reports profile bytes, count and the last cleanup, degraded while still over budget", async () => {
    const last = { ok: true as const, at: "2026-10-15T12:00:00.000Z", profileCount: 3, totalBytes: 5_000, budgetBytes: 4_000,
      cacheTrimmedBytes: 700, evicted: [{ tenantId: "A", domain: "x.com", account: "42" }], overBudget: true };
    const report = await buildHealthReporter({ ttlMs: 0, probes: {}, profileStorage: () => last })();
    expect(report.checks.profiles).toMatchObject({ status: "degraded", detail: expect.stringMatching(/3 profiles, 5000 of 4000 bytes.*evicted 1/) });
    expect(report.profileStorage).toMatchObject({ profileCount: 3, totalBytes: 5_000, lastCleanup: last });
    const failed = await buildHealthReporter({ ttlMs: 0, probes: {}, profileStorage: () => ({ ok: false, at: last.at, error: "statfs failed" }) })();
    expect(failed.checks.profiles).toMatchObject({ status: "degraded", detail: expect.stringMatching(/statfs failed/) });
    const none = await buildHealthReporter({ ttlMs: 0, probes: {} })();
    expect(none.checks.profiles).toBeUndefined();
  });

  it("fails the report when egress is down", async () => {
    const report = await buildHealthReporter({
      ttlMs: 0,
      probes: { egress: async () => ({ status: "down", detail: "407" }) },
    })();
    expect(report.ok).toBe(false);
    expect(report.status).toBe("down");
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
  it("reads only validated configuration, without a billable search", async () => {
    const body = JSON.stringify({ engines: [{ name: "serper", enabled: true }] });
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, status: 200, text: async () => body }));
    const out = await probeSearxng("http://searx.test:8888", {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(out.status).toBe("ok");
    expect(fetchImpl.mock.calls[0]![0]).toBe("http://searx.test:8888/config");
    expect(fetchImpl.mock.calls[0]![1]).toMatchObject({ redirect: "error" });
    expect(out.detail).toContain("search readiness is passive");
  });

  it("rejects invalid config and sanitizes unexpected failure details", async () => {
    const invalid = await probeSearxng("https://sx.test", { fetchImpl: (async () => new Response('{"results":[]}')) as typeof fetch });
    expect(invalid.status).toBe("down");
    const failed = await probeSearxng("https://sx.test", { fetchImpl: (async () => { throw new Error("Bearer private-token query=private"); }) as typeof fetch });
    expect(failed.status).toBe("down");
    expect(failed.detail).not.toContain("private");
  });

  it("refuses credential-bearing configured URLs without dispatch", async () => {
    const fetchImpl = vi.fn();
    expect((await probeSearxng("https://user:secret@sx.test", { fetchImpl })).status).toBe("down");
    expect(fetchImpl).not.toHaveBeenCalled();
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
        body: { domain: "example.test", cookies: [{ name: "session_id", value: "t", domain: ".example.test", path: "/" }] },
      },
      rest,
    );
    expect(res.status).toBe(200);
    expect(saved).toEqual([["example.test", 1]]);
    expect(Object.keys((REST_OPENAPI_SPEC as { paths: object }).paths)).toContain("/v1/sessions");
  });

  it("leaves sessions unwired when the server has no session store", () => {
    expect(buildRestFacadeDeps(fakeDeps(""), {}).sessions).toBeUndefined();
  });
});


describe("search rejects unrelated research", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  const query = "loveholidays 35B M5 Max flight";
  const junk = '<li class="b_algo"><h2><a href="https://pkmn.help/">Pokémon Type Calculator</a></h2></li>';
  const empty = `<html><body>${"No results. ".repeat(200)}</body></html>`;

  it("filters individual rows from a mixed private-engine response", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "http://sx.test");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ results: [
      { title: "loveholidays VP", url: "https://linkedin.com/profile" },
      { title: "M5 flight", url: "https://other.test" },
      { title: "35B M5 flight", content: "loveholidays engineer", url: "https://deploy.live/post" },
      { title: "M5 Max LED recipe", url: "https://recipes.test" },
    ] }))));
    const out = await buildRestFacadeDeps(fakeDeps(""), {}).search(query, {});
    expect(out).toMatchObject({ provider: "searxng", results: [
      { url: "https://deploy.live/post" }, { url: "https://other.test" },
    ] });
  });

  it("falls through from junk SearXNG results to useful browser results", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "http://sx.test");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ results: [
      { title: "Pokémon Type Calculator", url: "https://pkmn.help/" },
    ] }))));
    const deps = fakeDeps('<a class="result__a" href="https://deploy.live/post">Local LLMs on an M5 flight</a>');
    const out = await buildRestFacadeDeps(deps, {}).search(query, {});
    expect(out).toMatchObject({ provider: "duckduckgo", results: [{ title: "Local LLMs on an M5 flight" }] });
  });

  it("tries the configured private engine after a requested provider returns junk", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "http://sx.test");
    const fetchJson = vi.fn(async (_input: string) => new Response(JSON.stringify({ results: [
      { title: "Local LLMs on an M5 flight", url: "https://deploy.live/post" },
    ] })));
    vi.stubGlobal("fetch", fetchJson);
    const fetchBrowser = vi.fn(async () => junk);
    const deps = fakeDeps(""); deps.fetchHtml = fetchBrowser;
    const out = await buildRestFacadeDeps(deps, {}).search(query, { provider: "bing" });
    expect(out).toMatchObject({ provider: "searxng" });
    expect(fetchBrowser).toHaveBeenCalledTimes(1);
    expect(fetchJson).toHaveBeenCalledTimes(1);
  });

  it("uses contextual evidence when every provider misses one query token", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "http://sx.test");
    let fetchedUrl = "";
    const fetchJson = vi.fn(async (input: string) => {
      fetchedUrl = input;
      return new Response(JSON.stringify({ results: [
      { title: "loveholidays", url: "https://loveholidays.com/holidays" },
      {
        title: "Running local models on a flight",
        content: "A loveholidays engineer used a laptop for the trip",
        url: "https://deploy.live/article",
      },
      ] }));
    });
    vi.stubGlobal("fetch", fetchJson);
    const out = await buildRestFacadeDeps(fakeDeps(empty), {}).search(query.replace("35B ", ""), {
      context: "local models offline loveholidays engineer laptop",
    });
    expect(out).toMatchObject({
      provider: "searxng",
      results: [{ url: "https://deploy.live/article" }],
    });
    const providerQuery = new URL(fetchedUrl).searchParams.get("q");
    expect(providerQuery).toContain("loveholidays M5 Max flight");
    expect(providerQuery).toContain("local models offline");
  });

  it("rejects junk instead of returning it or treating a mixed ladder as empty", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "");
    const deps = fakeDeps("");
    deps.fetchHtml = async url => new URL(url).hostname === "www.bing.com" ? junk : empty;
    await expect(buildRestFacadeDeps(deps, {}).search(query, {})).rejects.toThrow(/off-topic results: bing/);
  });

  it("asks Serper with the key in a header when it is configured", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "");
    vi.stubEnv("HYPERCRAWL_SERPER_API_KEY", "serper-test-key");
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ organic: [
        { title: "Chris Cairns - CEO at Skylight | The Org", link: "https://theorg.com/org/skylight-digital/org-chart/chris-cairns" },
      ] }));
    }));
    const out = await buildRestFacadeDeps(fakeDeps(empty), {}).search("Chris Cairns Skylight", {});
    expect(out).toMatchObject({ provider: "serper", results: [{ url: "https://theorg.com/org/skylight-digital/org-chart/chris-cairns" }] });
    expect(calls[0]!.url).toBe("https://google.serper.dev/search?q=Chris%20Cairns%20Skylight");
    expect(calls[0]!.url).not.toContain("serper-test-key");
    expect((calls[0]!.init?.headers as Record<string, string>)["X-API-KEY"]).toBe("serper-test-key");
  });

  it("names a first-word-only answer as throttling, not as off-topic", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "");
    const deps = fakeDeps("");
    // Bing's answer to "Chris Cairns Skylight" from hypercrawl-vm on 2026-10-13.
    const firstWordOnly = [
      ["https://en.wikipedia.org/wiki/Chris", "Chris - Wikipedia"],
      ["https://www.youtube.com/@Chriskidsshow", "Chris kids show - YouTube"],
    ].map(([url, title]) => `<li class="b_algo"><h2><a href="${url}">${title}</a></h2></li>`).join("");
    deps.fetchHtml = async url => new URL(url).hostname === "www.bing.com" ? firstWordOnly : empty;
    await expect(buildRestFacadeDeps(deps, {}).search("Chris Cairns Skylight", {}))
      .rejects.toThrow(/first-word-only results, likely throttling this exit: bing/);
  });

  it("keeps an empty result when every configured provider returns no hits", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "");
    expect(await buildRestFacadeDeps(fakeDeps(empty), {}).search(query, {})).toMatchObject({ results: [] });
  });
});

describe("anonymous search retrieval", () => {
  it("keeps the exact site query and returns readable Lite results", async () => {
    const html = '<a class="result-link" href="https://docs.python.org/">Python asyncio documentation</a>';
    vi.mocked(fetchPublicText).mockResolvedValueOnce(html);
    const query = "site:python.org asyncio documentation";
    expect(await tryPublicSerp(getSerpProvider("duckduckgo")!, query, 1000)).toBe(html);
    const url = new URL(vi.mocked(fetchPublicText).mock.calls.at(-1)![0]);
    expect(url.origin).toBe("https://lite.duckduckgo.com");
    expect(url.searchParams.get("q")).toBe(query);
  });
  it.each(["<p>captcha</p>", "", "not a search response", '<form action="//duckduckgo.com/anomaly.js"><div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div></form>' + " ".repeat(2000)])("does not turn an unusable page into an empty answer", async body => {
    vi.mocked(fetchPublicText).mockResolvedValueOnce(body);
    expect(await tryPublicSerp(getSerpProvider("duckduckgo")!, "NASA", 1000)).toBeUndefined();
  });
  it("leaves network failures for the existing bounded fallback", async () => {
    vi.mocked(fetchPublicText).mockRejectedValueOnce(new Error("HTTP429"));
    expect(await tryPublicSerp(getSerpProvider("duckduckgo")!, "NASA", 1000)).toBeUndefined();
  });
  it.each(["site:iana.org example domains", "NASA"])("keeps the browser fallback available after off-topic anonymous results", async query => {
    vi.mocked(fetchPublicText).mockResolvedValueOnce('<rss><channel><item><link>https://offsite.test/</link><title>Unrelated weather</title></item></channel></rss>');
    expect(await tryPublicSerp(getSerpProvider("bing")!, query, 1000)).toBeUndefined();
  });
});

describe("POST /v1/accounts enrollment", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("pins a session sent without a proxy to its own exit and stores twitter as x", async () => {
    vi.stubEnv("HYPERCRAWL_PROXIES", "http://u:a@10.0.0.1:12323,http://u:b@10.0.0.2:12323");
    vi.stubEnv("HYPERCRAWL_NATIVE_PROXY", "http://u:a@10.0.0.1:12323");
    const put = vi.fn(async () => undefined);
    const accountStore = { listAllMeta: vi.fn(async () => []), put, deleteAccount: vi.fn() };
    const rest = buildRestFacadeDeps(fakeDeps(""), { accountStore: accountStore as never });
    await rest.enrollAccount!({ platform: "twitter", label: "reader-1", storageState: { cookies: [], origins: [] } });
    expect(put).toHaveBeenCalledWith(expect.objectContaining({
      platform: "x", label: "reader-1", health: "healthy", proxyUrl: "http://u:b@10.0.0.2:12323",
    }));
  });

  it("keeps an explicit proxy the caller chose", async () => {
    const put = vi.fn(async () => undefined);
    const rest = buildRestFacadeDeps(fakeDeps(""), { accountStore: { listAllMeta: vi.fn(async () => []), put, deleteAccount: vi.fn() } as never });
    await rest.enrollAccount!({ platform: "x", label: "a", storageState: { cookies: [], origins: [] }, proxyUrl: "http://mine:1" });
    expect(put).toHaveBeenCalledWith(expect.objectContaining({ proxyUrl: "http://mine:1" }));
  });
});

describe("platform reader over REST", () => {
  it("refuses unknown providers and unsupported capabilities loudly", async () => {
    const rest = buildRestFacadeDeps(fakeDeps(""), {});
    expect(await rest.platform!({ platform: "nope", capability: "posts", url: "https://x.com/a" })).toMatchObject({ blocked: true });
    expect(await rest.platform!({ platform: "x", capability: "guests", url: "https://x.com/a" })).toMatchObject({ blocked: true, reason: expect.stringContaining("does not support") });
  });

  it("hands X posts requests to the platform reader with the shared capture seams", async () => {
    const browserCaptureAll = vi.fn();
    platformMocks.platformFetch.mockResolvedValueOnce({ kind: "posts", records: [{ id: "7" }], engine: "native" });
    const rest = buildRestFacadeDeps({ ...fakeDeps(""), browserCaptureAll } as never, {});
    const out = await rest.platform!({ platform: "x", capability: "posts", url: "https://x.com/Altimor", limit: 20 });
    expect(out).toMatchObject({ records: [{ id: "7" }] });
    const [req, ctx] = platformMocks.platformFetch.mock.calls.at(-1)!;
    expect(req).toMatchObject({ capability: "posts", url: "https://x.com/Altimor", input: { platform: "x" }, limit: 20 });
    expect(ctx.browserCaptureAll).toBe(browserCaptureAll);
  });

  it("reports an unreadable profile as blocked, never as an empty success", async () => {
    platformMocks.platformFetch.mockResolvedValueOnce(null);
    const rest = buildRestFacadeDeps(fakeDeps(""), {});
    expect(await rest.platform!({ platform: "x", capability: "posts", url: "https://x.com/a" })).toMatchObject({ blocked: true });
  });
});

describe("org-dedicated accounts in /v1/accounts", () => {
  it("lists them but never reports them as available to the shared pool", async () => {
    const meta = { id: "1", platform: "instagram", label: "hs:org-a:dm-1", health: "healthy", banCount: 0, dedicated: true };
    const rest = buildRestFacadeDeps(fakeDeps(""), {
      accountStore: { listAllMeta: vi.fn(async () => [meta]), put: vi.fn(), deleteAccount: vi.fn() } as never,
    });
    const out = await rest.accounts!() as { platforms: Array<{ total: number; available: boolean }>; authenticatedCaptureAvailable: boolean };
    expect(out.platforms[0]).toMatchObject({ total: 1, available: false });
    expect(out.authenticatedCaptureAvailable).toBe(false);
  });
});

describe("LinkedIn current-profile REST boundary", () => {
  it("blocks platform captures before any provider runs", async () => {
    const before = platformMocks.platformFetch.mock.calls.length;
    const rest = buildRestFacadeDeps(fakeDeps(""), {});
    expect(await rest.platform!({ platform: "linkedin", capability: "profile", url: "https://www.linkedin.com/in/fixture/" }))
      .toMatchObject({ blocked: true, reason: expect.stringContaining("hypercrawl_linkedin_read") });
    expect(await rest.platform!({ platform: "x", capability: "posts", url: "https://www.linkedin.com/feed/" }))
      .toMatchObject({ blocked: true });
    expect(platformMocks.platformFetch.mock.calls.length).toBe(before);
  });
  it("rejects imported LinkedIn cookies, including mislabeled accounts and domains", async () => {
    const put = vi.fn(); const save = vi.fn(); const listAllMeta = vi.fn();
    const rest = buildRestFacadeDeps({ ...fakeDeps(""), authImport: save, authList: async () => [], authDelete: async () => 1 },
      { accountStore: { listAllMeta, put, deleteAccount: vi.fn() } as never });
    const storageState = { cookies: [{ name: "li_at", value: "fixture", domain: ".linkedin.com", path: "/" }], origins: [] };
    await expect(rest.enrollAccount!({ platform: "linkedin", label: "fixture", storageState: { cookies: [], origins: [] } })).rejects.toThrow(/current Chrome profile/);
    await expect(rest.enrollAccount!({ platform: "x", label: "fixture", storageState })).rejects.toThrow(/current Chrome profile/);
    await expect(rest.sessions!.save("linkedin.com", storageState.cookies)).rejects.toThrow(/current Chrome profile/);
    await expect(rest.sessions!.save("example.test", storageState.cookies)).rejects.toThrow(/current Chrome profile/);
    expect(put).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled(); expect(listAllMeta).not.toHaveBeenCalled();
  });
  it("does not advertise historical LinkedIn pool copies as usable", async () => {
    const rest = buildRestFacadeDeps(fakeDeps(""), { accountStore: {
      listAllMeta: async () => [{ tenantId: "t", platform: "linkedin", label: "fixture", health: "healthy", banCount: 0 }],
      put: vi.fn(), deleteAccount: vi.fn(),
    } as never });
    expect(await rest.accounts!()).toMatchObject({ authenticatedCaptureAvailable: false, platforms: [{ platform: "linkedin", available: false }] });
  });
});
