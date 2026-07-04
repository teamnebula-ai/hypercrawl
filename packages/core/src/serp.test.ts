import { describe, it, expect } from "vitest";
import { parseDuckDuckGoHtml } from "./serp.js";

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
});
