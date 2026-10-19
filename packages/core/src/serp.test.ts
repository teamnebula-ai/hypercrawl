import { describe, it, expect } from "vitest";
import { parseDuckDuckGoHtml, parseBingHtml, parseBingRss, unwrapBingHref, siteOperatorHost, enforceSiteOperator, parseBraveHtml, parseSearxngJson, parseSerperJson, serpProviderOrder, SERP_PROVIDERS, getSerpProvider, serpLooksBlocked, serpOptsFromEnv, unresponsiveEngines, searchBudgetFromEnv } from "./serp.js";

describe("parseDuckDuckGoHtml", () => {
  it("parses Lite table rows, unwraps destinations and excludes ads", () => {
    const html = `<table>
      <tr><td><a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fduckduckgo.com%2Fy.js%3Fad%3D1">Ad</a></td></tr>
      <tr><td><a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.python.org%2F3%2Flibrary%2Fasyncio.html">Python asyncio</a></td></tr>
      <tr><td class="result-snippet">Asynchronous I/O documentation.</td></tr>
    </table>`;
    expect(parseDuckDuckGoHtml(html)).toEqual([{ url: "https://docs.python.org/3/library/asyncio.html", title: "Python asyncio", snippet: "Asynchronous I/O documentation." }]);
  });
  it("decodes the /l/?uddg= redirect and pulls title + snippet", () => {
    const html = `
      <div class="result results_links web-result">
        <div class="result__body">
          <h2 class="result__title">
            <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage&amp;rut=abc">Example Page</a>
          </h2>
          <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage">This is the snippet text.</a>
        </div>
      </div>`;
    expect(parseDuckDuckGoHtml(html)).toEqual([
      { url: "https://example.com/page", title: "Example Page", snippet: "This is the snippet text." },
    ]);
  });
  it("handles a direct (non-redirect) href and omits a missing snippet", () => {
    const html = `<div class="result"><h2 class="result__title"><a class="result__a" href="https://direct.test/x">Direct Result</a></h2></div>`;
    expect(parseDuckDuckGoHtml(html)).toEqual([{ url: "https://direct.test/x", title: "Direct Result" }]);
  });
  it("dedupes repeated targets and skips non-http hrefs", () => {
    const html = `
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.test%2F">A one</a>
      <a class="result__a" href="https://a.test/">A two (dupe)</a>
      <a class="result__a" href="javascript:void(0)">bad</a>`;
    expect(parseDuckDuckGoHtml(html).map((r) => r.url)).toEqual(["https://a.test/"]);
  });
  it("drops ad/tracking/internal links that resolve back to a duckduckgo.com host", () => {
    // Organic external results always go through the /l/?uddg= redirect to a non-DDG
    // host. An href with no uddg param (an ad's y.js tracking link, an internal
    // settings/search link) resolves back to a duckduckgo.com host and must NOT
    // surface as an organic result — mirrors the internal-host guard in parseBraveHtml.
    const html = `
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Freal.test%2Fpage">Real Result</a>
      <a class="result__a" href="//duckduckgo.com/y.js?ad_provider=x&amp;u3=https%3A%2F%2Fsponsor.test">Sponsored</a>
      <a class="result__a" href="https://html.duckduckgo.com/html/?q=foo">Internal search</a>
      <a class="result__a" href="https://duckduckgo.com/settings">Settings</a>`;
    expect(parseDuckDuckGoHtml(html).map((r) => r.url)).toEqual(["https://real.test/page"]);
  });
});

describe("parseBingHtml", () => {
  it("extracts organic results (b_algo) with title + snippet", () => {
    const html = `
      <ol id="b_results">
        <li class="b_algo"><h2><a href="https://foo.test/a">Foo A</a></h2><div class="b_caption"><p>Foo snippet.</p></div></li>
        <li class="b_algo"><h2><a href="https://bar.test/b">Bar B</a></h2></li>
        <li class="b_ad"><h2><a href="https://ad.test/x">Ad</a></h2></li>
      </ol>`;
    expect(parseBingHtml(html)).toEqual([
      { url: "https://foo.test/a", title: "Foo A", snippet: "Foo snippet." },
      { url: "https://bar.test/b", title: "Bar B" },
    ]);
  });
});

describe("parseBraveHtml", () => {
  it("extracts results from snippet blocks, skipping non-http", () => {
    const html = `
      <div class="snippet" data-type="web"><a href="https://brave.test/1"><div class="title">Brave One</div></a><div class="snippet-description">Desc one.</div></div>
      <div class="snippet" data-type="web"><a href="https://brave.test/2"><div class="title">Brave Two</div></a></div>
      <div class="snippet"><a href="/local"><div class="title">skip relative-only</div></a></div>`;
    expect(parseBraveHtml("https://search.brave.com/search?q=x", html)).toEqual([
      { url: "https://brave.test/1", title: "Brave One", snippet: "Desc one." },
      { url: "https://brave.test/2", title: "Brave Two" },
    ]);
  });
});

describe("parseSearxngJson", () => {
  it("maps the JSON results array to SerpResult", () => {
    const json = JSON.stringify({
      results: [
        { url: "https://sx.test/1", title: "SX One", content: "content one" },
        { url: "https://sx.test/2", title: "SX Two" },
        { title: "no url — skipped" },
      ],
    });
    expect(parseSearxngJson(json)).toEqual([
      { url: "https://sx.test/1", title: "SX One", snippet: "content one" },
      { url: "https://sx.test/2", title: "SX Two" },
    ]);
  });
});

describe("provider registry", () => {
  it("exposes duckduckgo/bing/brave/searxng/serper", () => {
    expect(Object.keys(SERP_PROVIDERS).sort()).toEqual(["bing", "brave", "duckduckgo", "searxng", "serper"]);
  });
  it("getSerpProvider returns the provider or undefined", () => {
    expect(getSerpProvider("bing")?.id).toBe("bing");
    expect(getSerpProvider("nope")).toBeUndefined();
  });
  it("duckduckgo/bing build a query URL; searxng needs a configured base", () => {
    expect(SERP_PROVIDERS.duckduckgo.searchUrl("hello world")).toContain("q=hello%20world");
    expect(SERP_PROVIDERS.bing.searchUrl("a b")).toBe("https://www.bing.com/search?q=a%20b");
    expect(() => SERP_PROVIDERS.searxng.searchUrl("x", {})).toThrow(/base/i);
    expect(SERP_PROVIDERS.searxng.searchUrl("x", { searxngBaseUrl: "https://sx.test" })).toBe("https://sx.test/search?q=x&format=json");
  });
});

describe("parseBingRss", () => {
  it("extracts organic RSS destinations and excludes unsafe, duplicate and internal links", () => {
    const item = (url: string, title = "Example Domains") => `<item><title>${title}</title><link>${url}</link><description>Public example domains</description></item>`;
    const xml = `<rss><channel>${item("https://www.iana.org/help/example-domains")}${item("https://www.iana.org/help/example-domains")}${item("javascript:alert(1)")}${item("https://www.bing.com/search?q=ignored")}</channel></rss>`;
    expect(parseBingRss(xml)).toEqual([{ title: "Example Domains", url: "https://www.iana.org/help/example-domains", snippet: "Public example domains" }]);
    expect(getSerpProvider("bing")!.parse(xml, "https://www.bing.com/search")).toEqual(parseBingRss(xml));
  });
});

describe("serpLooksBlocked", () => {
  it("recognizes DuckDuckGo Lite's large image puzzle without a captcha marker", () => {
    const puzzle = '<form action="//duckduckgo.com/anomaly.js"><div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div></form>' + " ".repeat(14000);
    expect(serpLooksBlocked(puzzle, [])).toBe(true);
  });
  const CHALLENGE = "<html><body>Please complete the CAPTCHA to continue</body></html>";

  it("flags a challenge page that parsed to zero results", () => {
    expect(serpLooksBlocked(CHALLENGE, [])).toBe(true);
  });

  it("does not flag a genuine zero-hit query with no challenge marker", () => {
    // The distinction that matters: retrying this would burn every exit in the pool
    // to rediscover the same nothing.
    //
    // The body is now realistically sized. The original fixture was 57 bytes,
    // which no engine returns for any query -- a real zero-hit page still ships
    // the search box and footer. That mattered once a truncated body became a
    // blocked signal in its own right (DuckDuckGo's 273-byte error stub carried
    // no marker at all). The test's INTENT is unchanged: a genuinely empty page
    // must not be retried.
    const realEmptyPage =
      "<html><body><form id='search_form'></form><p>No results found for that query.</p>" +
      `<footer>${"about privacy settings help ".repeat(80)}</footer></body></html>`;
    expect(serpLooksBlocked(realEmptyPage, [])).toBe(false);
  });

  it("does not apply the size floor to a JSON provider's honest empty answer", () => {
    // SearXNG replies `{"results":[]}`. Fourteen bytes, and completely valid.
    expect(serpLooksBlocked('{"results":[]}', [], { json: true })).toBe(false);
    // Same body without the json hint is treated as a truncated stub.
    expect(serpLooksBlocked('{"results":[]}', [])).toBe(true);
  });

  it("does not flag a working page that merely mentions a marker word", () => {
    // A results page about captchas is not a captcha page — results present wins.
    const hits = [{ url: "https://a.test/", title: "How CAPTCHA works" }];
    expect(serpLooksBlocked(CHALLENGE, hits)).toBe(false);
  });

  it("detects Google's interstitial wording", () => {
    expect(serpLooksBlocked("Our systems have detected unusual traffic from your network", [])).toBe(true);
  });

  it("detects the SearXNG/Anubis browser check", () => {
    expect(serpLooksBlocked("<title>Verifying your browser…</title>", [])).toBe(true);
  });
});

describe("serpLooksBlocked: truncated error stubs", () => {
  /**
   * DuckDuckGo's real failure body, observed on hypercrawl-vm 2026-08-27. It is
   * not a challenge: no captcha, no "unusual traffic", no engine chrome. Every
   * query -- including bare "coffee" -- returned this, and because it matched no
   * marker it was reported to callers as a legitimate empty result set.
   */
  const DDG_ERROR_STUB =
    '<html><head></head><body>If this persists, please <a href="mailto:error-lite+84f2@duckduckgo.com?subject=Error getting results">email us</a>.<br> Our support email address includes an anonymized error code that helps us understand the context of your search. </body></html>';

  it("treats DuckDuckGo's error stub as blocked", () => {
    expect(serpLooksBlocked(DDG_ERROR_STUB, [])).toBe(true);
  });

  it("treats any sub-kilobyte body with no results as blocked", () => {
    expect(serpLooksBlocked("<html><body>whatever</body></html>", [])).toBe(true);
  });

  it("still reports a full-size zero-hit page as NOT blocked", () => {
    const realEmptyPage =
      "<html><body><form id='search_form'></form><p>No results.</p>" +
      `<footer>${"about privacy settings help ".repeat(80)}</footer></body></html>`;
    expect(realEmptyPage.length).toBeGreaterThan(1500);
    expect(serpLooksBlocked(realEmptyPage, [])).toBe(false);
  });

  it("never calls a page blocked when results were parsed, however short", () => {
    expect(serpLooksBlocked("tiny", [{ title: "t", url: "https://x.test/", snippet: "" }])).toBe(false);
  });
});

describe("Bing redirect unwrapping", () => {
  const enc = (u: string) => "a1" + Buffer.from(u, "utf8").toString("base64url");

  it("unwraps ck/a to the destination the result actually points at", () => {
    const href = `https://www.bing.com/ck/a?!&&p=abc&u=${enc("https://www.instagram.com/roaster/")}&ntb=1`;
    expect(unwrapBingHref(href)).toBe("https://www.instagram.com/roaster/");
  });

  it("parses a real b_algo list into destination urls, not wrappers", () => {
    const html =
      '<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?u=' +
      enc("https://www.instagram.com/roaster/") +
      '">Roaster</a></h2><div class="b_caption"><p>beans</p></div></li>';
    const out = parseBingHtml(html);
    expect(out).toHaveLength(1);
    expect(out[0]!.url).toBe("https://www.instagram.com/roaster/");
    // The whole point: a caller filtering on the destination host now sees it.
    expect(out[0]!.url).not.toContain("bing.com");
  });

  it("drops a wrapper that unwraps back to bing (settings, image tabs, ads)", () => {
    const href = `https://www.bing.com/ck/a?u=${enc("https://www.bing.com/images/search?q=x")}`;
    expect(unwrapBingHref(href)).toBeNull();
  });

  it("drops a bing link carrying no u payload", () => {
    expect(unwrapBingHref("https://www.bing.com/search?q=coffee")).toBeNull();
  });

  it("drops a wrapper whose payload is not a url", () => {
    expect(unwrapBingHref(`https://www.bing.com/ck/a?u=${enc("not-a-url")}`)).toBeNull();
  });

  it("passes a direct non-bing href through untouched", () => {
    expect(unwrapBingHref("https://example.com/x")).toBe("https://example.com/x");
  });
});

describe("site: operator enforcement", () => {
  const r = (url: string) => ({ url, title: "t" });

  it("extracts the host from a site: operator", () => {
    expect(siteOperatorHost("coffee site:instagram.com")).toBe("instagram.com");
    expect(siteOperatorHost("site:example.co.uk widgets")).toBe("example.co.uk");
    expect(siteOperatorHost("plain query")).toBeNull();
  });

  it("keeps only results on the requested host, subdomains included", () => {
    const out = enforceSiteOperator("x site:instagram.com", [
      r("https://www.instagram.com/a/"),
      r("https://instagram.com/b/"),
      r("https://evil.com/instagram.com/c"),
      r("https://youtube.com/watch"),
    ]);
    expect(out.results.map((x) => x.url)).toEqual([
      "https://www.instagram.com/a/",
      "https://instagram.com/b/",
    ]);
    expect(out.ignored).toBe(false);
  });

  it("flags an engine that returned rows but honoured no site: at all", () => {
    // Exactly what Bing did through a shared residential exit: ten organic
    // results, correct title, none on the requested host.
    const out = enforceSiteOperator("coffee site:instagram.com", [
      r("https://www.youtube.com/x"),
      r("https://windy.app/y"),
    ]);
    expect(out.results).toEqual([]);
    expect(out.ignored).toBe(true);
  });

  it("does not flag an engine that genuinely found nothing", () => {
    // No rows at all is the zero-hit case, handled elsewhere; it must not be
    // mistaken for the operator being ignored.
    expect(enforceSiteOperator("x site:instagram.com", []).ignored).toBe(false);
  });

  it("passes a query with no site: operator through untouched", () => {
    const rows = [r("https://a.test/"), r("https://b.test/")];
    const out = enforceSiteOperator("plain query", rows);
    expect(out.results).toHaveLength(2);
    expect(out.ignored).toBe(false);
  });

  it("enforces a site: operator that carries a path, as in site:linkedin.com/in", () => {
    // 2026-10-13: "Jeff Cole Hidden Level CEO site:linkedin.com/in" was not
    // recognised as a site: query, so Bing's Jeff Bezos pages were accepted.
    expect(siteOperatorHost("Jeff Cole site:linkedin.com/in")).toBe("linkedin.com");
    const out = enforceSiteOperator("Jeff Cole Hidden Level CEO site:linkedin.com/in", [
      r("https://en.wikipedia.org/wiki/Jeff_Bezos"),
      r("https://www.forbes.com/profile/jeff-bezos/"),
      r("https://www.linkedin.com/company/hidden-level"),
      r("https://www.linkedin.com/in/jeffrey-cole-b2907836"),
      r("https://www.linkedin.com/inbox/x"),
    ]);
    expect(out.results.map((x) => x.url)).toEqual(["https://www.linkedin.com/in/jeffrey-cole-b2907836"]);
    expect(out.ignored).toBe(false);
  });

  it("flags an engine that honoured neither the host nor the path", () => {
    const out = enforceSiteOperator("x site:linkedin.com/in", [r("https://en.wikipedia.org/wiki/Jeff_Bezos")]);
    expect(out).toEqual({ results: [], ignored: true });
  });

  it("is not fooled by the host appearing in a path", () => {
    const out = enforceSiteOperator("x site:instagram.com", [r("https://spam.test/instagram.com/")]);
    expect(out.results).toEqual([]);
    expect(out.ignored).toBe(true);
  });
});

describe("serpOptsFromEnv (single source for provider config)", () => {
  it("returns the searxng base url when set", () => {
    expect(serpOptsFromEnv({ HYPERCRAWL_SEARXNG_URL: "http://searx:8888" })).toEqual({
      searxngBaseUrl: "http://searx:8888",
    });
  });

  it("returns empty opts when unset, so an unconfigured searxng is skipped not misfetched", () => {
    expect(serpOptsFromEnv({})).toEqual({});
    // A provider that needs it still throws from searchUrl, which the caller
    // treats as 'unavailable' -- the point of the empty result here.
    expect(serpOptsFromEnv({ HYPERCRAWL_SEARXNG_URL: "" })).toEqual({});
  });
})

describe("unresponsiveEngines (a metasearch node admitting it could not answer)", () => {
  it("names the upstreams SearXNG reports as unresponsive", () => {
    // The literal shape observed on hypercrawl-vm 2026-09-10, when every public
    // engine behind SearXNG was rate-limited or captcha-walled at once.
    const body = JSON.stringify({
      results: [],
      unresponsive_engines: [
        ["brave", "Suspended: too many requests"],
        ["duckduckgo", "CAPTCHA"],
        ["startpage", "Suspended: CAPTCHA"],
      ],
    });
    expect(unresponsiveEngines(body)).toEqual(["brave", "duckduckgo", "startpage"]);
  });

  it("is empty for a healthy answer, non-JSON, and a body without the field", () => {
    expect(unresponsiveEngines(JSON.stringify({ results: [{ url: "https://a.test/" }] }))).toEqual([]);
    expect(unresponsiveEngines("<html>not json</html>")).toEqual([]);
    expect(unresponsiveEngines(JSON.stringify({ results: [] }))).toEqual([]);
  });
});

describe("serpLooksBlocked treats a failed metasearch as blocked, not empty", () => {
  it("flags a JSON zero whose upstream engines all failed", () => {
    // Without this, a node whose every engine was blocked reads as an honest
    // zero-hit query and the caller is handed [] as a real answer.
    const body = JSON.stringify({ results: [], unresponsive_engines: [["brave", "Suspended"]] });
    expect(serpLooksBlocked(body, [], { json: true })).toBe(true);
  });

  it("still calls a clean JSON zero an honest empty result", () => {
    expect(serpLooksBlocked(JSON.stringify({ results: [] }), [], { json: true })).toBe(false);
  });

  it("ignores unresponsive upstreams when the node still returned rows", () => {
    // Partial degradation that still answered the question is not a block.
    const body = JSON.stringify({
      results: [{ url: "https://a.test/" }],
      unresponsive_engines: [["brave", "Suspended"]],
    });
    expect(serpLooksBlocked(body, [{ url: "https://a.test/", title: "a" }], { json: true })).toBe(false);
  });
});

describe("searchBudgetFromEnv", () => {
  it("defaults inside a typical client read timeout", () => {
    // Measured worst case with the egress proxy dead: ddg 22.8s + brave 30.6s +
    // bing 30.7s = ~84s, which every caller timed out on before the server could
    // report what was wrong.
    expect(searchBudgetFromEnv({})).toEqual({ totalMs: 20_000, perEngineMs: 6_000 });
  });

  it("takes an operator override", () => {
    expect(
      searchBudgetFromEnv({ HYPERCRAWL_SEARCH_BUDGET_MS: "9000", HYPERCRAWL_SEARCH_ENGINE_TIMEOUT_MS: "3000" }),
    ).toEqual({ totalMs: 9_000, perEngineMs: 3_000 });
  });

  it("ignores junk and zero rather than disabling the budget", () => {
    // A budget of 0 would make every search fail before it started; "unset it by
    // typing nonsense" is not a feature.
    expect(searchBudgetFromEnv({ HYPERCRAWL_SEARCH_BUDGET_MS: "0" }).totalMs).toBe(20_000);
    expect(searchBudgetFromEnv({ HYPERCRAWL_SEARCH_BUDGET_MS: "soon" }).totalMs).toBe(20_000);
  });
});

describe("serper provider (paid Google results for person lookups)", () => {
  it("parses Serper organic rows", () => {
    const body = JSON.stringify({ organic: [
      { title: "Chris Cairns - CEO at Skylight | The Org", link: "https://theorg.com/org/skylight-digital/org-chart/chris-cairns", snippet: "Chris Cairns is the CEO" },
      { title: "no link" },
      { title: "duplicate", link: "https://theorg.com/org/skylight-digital/org-chart/chris-cairns" },
    ] });
    expect(parseSerperJson(body)).toEqual([{ url: "https://theorg.com/org/skylight-digital/org-chart/chris-cairns", title: "Chris Cairns - CEO at Skylight | The Org", snippet: "Chris Cairns is the CEO" }]);
    expect(parseSerperJson("not json")).toEqual([]);
  });
  it("sends the key in a header, never in the URL", () => {
    const serper = getSerpProvider("serper")!;
    const url = serper.searchUrl("Chris Cairns Skylight", { serperApiKey: "k-123" });
    expect(url).toBe("https://google.serper.dev/search?q=Chris%20Cairns%20Skylight");
    expect(url).not.toContain("k-123");
    expect(serper.request?.("Chris Cairns Skylight", { serperApiKey: "k-123" })).toEqual({ headers: { "X-API-KEY": "k-123" } });
  });
  it("fails loudly when asked for without a key", () => {
    expect(() => getSerpProvider("serper")!.searchUrl("x", {})).toThrow(/HYPERCRAWL_SERPER_API_KEY/);
  });
  it("reads the key from the environment", () => {
    expect(serpOptsFromEnv({ HYPERCRAWL_SERPER_API_KEY: "k-1" })).toEqual({ serperApiKey: "k-1" });
  });
  it("runs after SearXNG and before the public engines, only when configured", () => {
    expect(serpProviderOrder("Chris Cairns", { searxngConfigured: true, serperConfigured: true }).slice(0, 2)).toEqual(["searxng", "serper"]);
    expect(serpProviderOrder("Chris Cairns", { searxngConfigured: false, serperConfigured: true })[0]).toBe("serper");
    expect(serpProviderOrder("Chris Cairns", { searxngConfigured: true })).not.toContain("serper");
  });
});
