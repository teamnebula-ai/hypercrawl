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
  it("allows cross-origin when sameOrigin is false", () => {
    const html = `<a href="https://other.test/z">off</a>`;
    expect(extractLinks(html, base, { sameOrigin: false })).toEqual(["https://other.test/z"]);
  });
});
