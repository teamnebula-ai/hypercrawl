/**
 * Regression: the HTML parsers must stay LINEAR on hostile input.
 *
 * These functions run over pages fetched from Instagram through a proxy, so the
 * input is attacker-influenced. Before the quantifiers were bounded, CodeQL
 * flagged six polynomial-ReDoS sites here (js/polynomial-redos): a long run the
 * greedy group can consume, followed by a character that fails the match,
 * forces the engine to retry from every offset -- quadratic in input size.
 *
 * THE INPUT SHAPE MATTERS, and a naive one proves nothing. V8 prefilters on a
 * required literal, so a string that simply omits "Followers" fails instantly
 * without ever backtracking; an earlier version of this test did exactly that
 * and passed against the VULNERABLE regex. The literal must be PRESENT, with a
 * non-matching character between it and the long run. Measured on the
 * unbounded form: 3ms at 2K, 38ms at 8K, 251ms at 20K -- unmistakably
 * super-linear, and seconds at the size of a real Instagram page.
 *
 * The assertion is a wall-clock ceiling because the point is the COMPLEXITY
 * CLASS, not a benchmark. Bounded, these run in single-digit milliseconds, so a
 * 1.5s ceiling fails loudly if the quadratic behaviour returns without flaking
 * on a loaded CI box.
 */
import { describe, it, expect } from "vitest";
import { extractEmbeddedUser, extractMetaCounts } from "./instagram.js";

const CEILING_MS = 1500;
const N = 150_000;

function timed(fn: () => unknown): number {
  const t0 = Date.now();
  fn();
  return Date.now() - t0;
}

describe("instagram parsers resist polynomial ReDoS", () => {
  it("extractMetaCounts stays linear on a long comma run before a present literal", () => {
    const content = `${",".repeat(N)}X Followers`;
    const html = `<meta name="description" content="${content}">`;
    expect(timed(() => extractMetaCounts(html))).toBeLessThan(CEILING_MS);
  });

  it("extractMetaCounts stays linear for the Following and Posts variants", () => {
    const html =
      `<meta name="description" content="${"1".repeat(N)}X Following">` +
      `<meta name="description" content="${"9".repeat(N)}X Posts">`;
    expect(timed(() => extractMetaCounts(html))).toBeLessThan(CEILING_MS);
  });

  it("extractMetaCounts stays linear on a meta tag that never closes", () => {
    expect(timed(() => extractMetaCounts(`<meta ${"a".repeat(N)}`))).toBeLessThan(CEILING_MS);
  });

  it("extractEmbeddedUser stays linear on a script tag that never closes", () => {
    const html = `<script ${"a".repeat(N)}`;
    expect(timed(() => extractEmbeddedUser(html))).toBeLessThan(CEILING_MS);
  });

  it("extractEmbeddedUser stays linear on an unterminated _sharedData assignment", () => {
    const html = `window._sharedData = {${"\t".repeat(N)}`;
    expect(timed(() => extractEmbeddedUser(html))).toBeLessThan(CEILING_MS);
  });

  it("extractEmbeddedUser stays linear on many unclosed application/json script tags", () => {
    // The shape CodeQL named: repetitions of `<script type="application/json">a`.
    // Bounding the quantifiers does NOT fix this one -- the paired regex sends its
    // lazy body group scanning to end-of-input once per start position. Measured on
    // the paired form: 2ms at 500 reps, 17ms at 2K, 149ms at 6K. Quadratic.
    const evil = '<script type="application/json">a'.repeat(40_000);
    expect(timed(() => extractEmbeddedUser(evil))).toBeLessThan(CEILING_MS);
  });

  it("still finds a user object in a well-formed application/json blob", () => {
    const html =
      '<head><script type="application/json" data-x="1">' +
      JSON.stringify({ data: { user: { username: "realuser", biography: "bio" } } }) +
      "</script></head>";
    const u = extractEmbeddedUser(html);
    expect(u).toMatchObject({ username: "realuser" });
  });

  it("still scans past a non-json script tag to a later json blob", () => {
    const html =
      "<script>var a=1;</script>" +
      '<script type="application/json">' +
      JSON.stringify({ user: { username: "later", biography: "b" } }) +
      "</script>";
    expect(extractEmbeddedUser(html)).toMatchObject({ username: "later" });
  });

  it("still parses a real meta description correctly", () => {
    const html =
      '<meta property="og:description" content="104M Followers, 96 Following, 4,889 Posts - See Instagram photos">';
    expect(extractMetaCounts(html)).toMatchObject({ posts: 4889 });
  });
});
