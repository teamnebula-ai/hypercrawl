/**
 * rest-wiring tests — the façade operation adapters over a fake ServerDeps. No
 * network: fetchHtml is stubbed, so crawl's html->markdown conversion and
 * search's fetch->parse are verified directly.
 */

import { describe, it, expect } from "vitest";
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
