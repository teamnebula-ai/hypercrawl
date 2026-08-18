import { describe, it, expect } from "vitest";
import { parseDuckDuckGoHtml, parseBingHtml, parseBraveHtml, parseSearxngJson, SERP_PROVIDERS, getSerpProvider, serpLooksBlocked } from "./serp.js";

describe("parseDuckDuckGoHtml", () => {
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
  it("exposes duckduckgo/bing/brave/searxng", () => {
    expect(Object.keys(SERP_PROVIDERS).sort()).toEqual(["bing", "brave", "duckduckgo", "searxng"]);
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

describe("serpLooksBlocked", () => {
  const CHALLENGE = "<html><body>Please complete the CAPTCHA to continue</body></html>";

  it("flags a challenge page that parsed to zero results", () => {
    expect(serpLooksBlocked(CHALLENGE, [])).toBe(true);
  });

  it("does not flag a genuine zero-hit query with no challenge marker", () => {
    // The distinction that matters: retrying this would burn every exit in the pool
    // to rediscover the same nothing.
    expect(serpLooksBlocked("<html><body>No results found for that query.</body></html>", [])).toBe(false);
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
