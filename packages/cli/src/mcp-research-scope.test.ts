import { describe, expect, it } from "vitest";
import { permitsResearchRequest } from "./mcp-research-scope.js";

const call = (name: string, args: unknown) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
const permits = (permissions: string[], name: string, args: unknown) => permitsResearchRequest(permissions, "POST", call(name, args));

/**
 * Research keys are admitted per ROUTED tool: a verb call is allowed exactly when
 * the legacy tool it routes to, with the arguments it routes, would be allowed.
 */
describe("research scope through the verbs", () => {
  it.each<[string[], string, Record<string, unknown>]>([
    [["crawl"], "hypercrawl_read", { url: "https://example.com", public: true }],
    [["crawl"], "hypercrawl_read", { url: "https://example.com", mode: "site", maxPages: 12, maxDepth: 2, sameOrigin: true }],
    [["crawl"], "hypercrawl_read", { url: "https://example.com", mode: "site", track: false }],
    [["search"], "hypercrawl_find", { query: "example" }],
    [["search"], "hypercrawl_find", { action: "search", query: "example", maxResults: 5 }],
    [["crawl", "search"], "hypercrawl_find", { query: "example", scrape: true }],
    [["generate_public"], "hypercrawl_data", { action: "generate", url: "https://example.com", public: true }],
    [["generate_public"], "hypercrawl_status", { action: "tools", domain: "example.com" }],
  ])("admits %j %s %j", (permissions, name, args) => {
    expect(permits(permissions, name, args)).toBe(true);
  });

  it.each<[string[], string, unknown]>([
    // full browser crawl, LinkedIn, and site data/tracking are not research operations
    [["crawl"], "hypercrawl_read", { url: "https://example.com" }],
    [["crawl"], "hypercrawl_read", { url: "https://example.com", mode: "linkedin" }],
    [["crawl"], "hypercrawl_read", { url: "https://example.com", mode: "site", track: true }],
    [["crawl"], "hypercrawl_data", { action: "site", url: "https://example.com" }],
    [["crawl"], "hypercrawl_read", { url: "https://example.com", public: true, headers: {} }],
    [["crawl"], "hypercrawl_read", { url: "https://example.com", public: "true" }],
    [["search"], "hypercrawl_read", { url: "https://example.com", public: true }],
    // search needs search; scraping results also needs crawl
    [["crawl"], "hypercrawl_find", { query: "example" }],
    [["search"], "hypercrawl_find", { query: "example", scrape: true }],
    [["search"], "hypercrawl_find", { action: "map", url: "https://example.com" }],
    [["search"], "hypercrawl_find", { action: "platform", platform: "reddit", query: "x" }],
    [["search"], "hypercrawl_find", { query: "example", searxngBaseUrl: "http://localhost" }],
    // generation must be public and needs its own permission
    [["generate_public"], "hypercrawl_data", { action: "generate", url: "https://example.com" }],
    [["crawl", "search"], "hypercrawl_data", { action: "generate", url: "https://example.com", public: true }],
    [["generate_public"], "hypercrawl_data", { url: "https://example.com" }],
    [["generate_public"], "hypercrawl_status", {}],
    [["generate_public"], "hypercrawl_status", { action: "tools", domain: "example.com", tenantId: "other" }],
    // action scripts are not a research operation
    [["crawl", "search", "generate_public"], "hypercrawl_status", { action: "scripts" }],
    // other verbs, unknown actions and malformed arguments
    [["crawl", "search", "generate_public"], "hypercrawl_act", { action: "click", sessionId: "s" }],
    [["crawl", "search", "generate_public"], "hypercrawl_session", { action: "list" }],
    [["crawl", "search", "generate_public"], "hypercrawl_watch", { action: "list" }],
    [["crawl", "search", "generate_public"], "hypercrawl_runs", { action: "list" }],
    [["crawl", "search"], "hypercrawl_find", { action: "bogus", query: "x" }],
    [["crawl"], "hypercrawl_read", null],
    [["crawl"], "hypercrawl_read", []],
  ])("rejects %j %s %j", (permissions, name, args) => {
    expect(permits(permissions, name, args)).toBe(false);
  });

  it("keeps admitting the exact legacy names", () => {
    expect(permits(["crawl"], "hypercrawl_crawl_public", { url: "https://example.com" })).toBe(true);
    expect(permits(["search"], "hypercrawl_search", { query: "example" })).toBe(true);
    expect(permits(["generate_public"], "hypercrawl_generate_public", { url: "https://example.com" })).toBe(true);
  });
});
