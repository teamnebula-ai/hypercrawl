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
  it("treats a wildcard-free pattern as a path prefix: the path itself and everything beneath it", () => {
    const html =
      `<a href="/3/tutorial/">idx</a><a href="/3/tutorial/appetite.html">ap</a>` +
      `<a href="/3/tutorial/sub/x.html">deep</a><a href="/3/library/">lib</a><a href="/3/tutorialx">near</a>`;
    expect(extractLinks(html, "https://docs.test/3/tutorial/", { includePaths: ["/3/tutorial/"] })).toEqual([
      "https://docs.test/3/tutorial/",
      "https://docs.test/3/tutorial/appetite.html",
      "https://docs.test/3/tutorial/sub/x.html",
    ]);
    // Without the trailing slash it still scopes to the directory, never a sibling like /3/tutorialx.
    expect(extractLinks(html, "https://docs.test/3/tutorial/", { includePaths: ["/3/tutorial"] })).not.toContain(
      "https://docs.test/3/tutorialx",
    );
  });
  it("a wildcard-free exclude drops the path and its children but not a longer sibling", () => {
    const html = `<a href="/blog/2">2</a><a href="/blog/2/c">2c</a><a href="/blog/20">20</a>`;
    expect(extractLinks(html, base, { excludePaths: ["/blog/2"] })).toEqual(["https://x.test/blog/20"]);
  });
  it("allows cross-origin when sameOrigin is false", () => {
    const html = `<a href="https://other.test/z">off</a>`;
    expect(extractLinks(html, base, { sameOrigin: false })).toEqual(["https://other.test/z"]);
  });
  it("resolves relative links against a <base href> (spec), not the document URL", () => {
    // Same-origin <base> pointing at a different subpath: `rel` must resolve
    // under /other/, not /dir/ (the fetched page's directory).
    const html = `<head><base href="https://x.test/other/"></head><body><a href="rel">r</a><a href="/abs">a</a></body>`;
    expect(extractLinks(html, base)).toEqual(["https://x.test/other/rel", "https://x.test/abs"]);
  });
  it("resolves a relative <base href> against the document URL first", () => {
    const html = `<base href="/root/"><a href="rel">r</a>`;
    expect(extractLinks(html, base)).toEqual(["https://x.test/root/rel"]);
  });
  it("uses the first <base href> in document order (spec) and ignores later ones", () => {
    const html = `<base href="https://x.test/first/"><base href="https://x.test/second/"><a href="rel">r</a>`;
    expect(extractLinks(html, base)).toEqual(["https://x.test/first/rel"]);
  });
  it("scopes against the crawl origin even when <base href> is cross-origin", () => {
    // A cross-origin <base> genuinely sends the relative link off-site, so the
    // default same-origin filter drops it; sameOrigin:false keeps the resolved url.
    const html = `<base href="https://cdn.test/app/"><a href="rel">r</a>`;
    expect(extractLinks(html, base)).toEqual([]);
    expect(extractLinks(html, base, { sameOrigin: false })).toEqual(["https://cdn.test/app/rel"]);
  });
  it("falls back to the document URL when <base> has an empty or absent href", () => {
    expect(extractLinks(`<base href=""><a href="rel">r</a>`, base)).toEqual(["https://x.test/dir/rel"]);
    expect(extractLinks(`<base target="_blank"><a href="rel">r</a>`, base)).toEqual(["https://x.test/dir/rel"]);
  });
});
