import { describe, expect, it } from "vitest";
import { extractEmbeddedData } from "./hydration.js";

const sources = (html: string) => extractEmbeddedData(html).map((r) => r.source);
const find = (html: string, source: string) => extractEmbeddedData(html).find((r) => r.source === source)?.data as Record<string, unknown> | undefined;

describe("extractEmbeddedData: malformed real-world JSON", () => {
  it("keeps a JSON-LD record whose strings carry raw newlines and tabs", () => {
    const html = `<script type="application/ld+json">{"@type":"JobPosting","title":"Staff Engineer","description":"<p>line one</p>
<p>	line two</p>","employmentType":"FULLTIME"}</script>`;
    const ld = find(html, "json-ld");
    expect(ld?.title).toBe("Staff Engineer");
    expect(ld?.employmentType).toBe("FULLTIME");
  });

  it("does not guess where a string ends when a quote inside it is unescaped", () => {
    // Which quote closes the string is ambiguous, so any repair would be a guess
    // about the record's structure: drop the blob instead.
    const html = `<script type="application/ld+json">{"@type":"JobPosting","title":"Staff Engineer","description":"<a href=\\"mailto:REDACTED">apply</a>","hiringOrganization":{"@type":"Organization","name":"Example Co"}}</script>`;
    expect(sources(html)).toEqual([]);
  });

  it("keeps an assignment whose JSON has an invalid escape", () => {
    const html = `<script>window.__remixContext = {"state":{"jobPost":{"title":"Account Executive","content":"mail \\REDACTED@example.invalid"}}};</script>`;
    const remix = find(html, "__remixContext") as { state: { jobPost: { title: string } } } | undefined;
    expect(remix?.state.jobPost.title).toBe("Account Executive");
  });

  it("does not invent records from text that is not JSON at all", () => {
    expect(sources(`<script type="application/ld+json">not json at all</script>`)).toEqual([]);
  });
});

describe("extractEmbeddedData: generic window state", () => {
  it("captures window.__X__ = {...} state globals it does not know by name", () => {
    const html = `<script>window.__INITIAL_STATE__ = {"page":{"title":"Accept a payment"}};</script>`;
    expect(find(html, "window.__INITIAL_STATE__")).toEqual({ page: { title: "Accept a payment" } });
  });

  it("captures a JS object literal with unquoted keys and a trailing comma", () => {
    const html = `<script> window.storefront = { STATE_FROM_SERVER: {"app":{"title":"Home"}},\n REMOTE: "prod",\n };</script>`;
    expect(find(html, "window.storefront")).toEqual({ STATE_FROM_SERVER: { app: { title: "Home" } }, REMOTE: "prod" });
  });

  it("skips analytics globals and does not duplicate the named framework blobs", () => {
    const html = `<script>window.dataLayer = [{"event":"pageview"}]; window.__NUXT__ = {"data":[{"a":1}]};</script>`;
    expect(sources(html)).toEqual(["__NUXT__"]);
  });
});
