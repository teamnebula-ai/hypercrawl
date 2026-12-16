/** hypercrawl_search: a LinkedIn profile or company query uses LinkedIn's own search on the Mac before any proxied engine. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerSiteTools, type SiteToolDeps } from "./site-tools.js";

vi.mock("./public-serp.js", () => ({ tryPublicSerp: async () => undefined }));
const QUERY = "site:linkedin.com/in Jane Doe Acme";
const HIT = { title: "Jane Doe", url: "https://www.linkedin.com/in/jane-doe/", snippet: "CTO at Acme" };
const serp = `<div class="result"><a class="result__a" href="https://www.linkedin.com/in/jane-doe-web/">Jane Doe - Acme</a><a class="result__snippet">Jane Doe at Acme</a></div>`;
beforeEach(() => { for (const k of ["HYPERCRAWL_SEARXNG_URL", "HYPERCRAWL_SERPER_API_KEY", "HYPERCRAWL_PROXIES"]) vi.stubEnv(k, ""); });
afterEach(() => { vi.unstubAllEnvs(); });

async function search(over: Partial<SiteToolDeps>, args: Record<string, unknown> = {}) {
  const fetchHtml = vi.fn(async () => serp);
  const recordRequest = vi.fn(async () => undefined);
  const server = new McpServer({ name: "t", version: "0" });
  registerSiteTools(server, { fetchHtml, registry: { recordRequest }, tenantId: "t", ...over });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const r = await client.callTool({ name: "hypercrawl_search", arguments: { query: QUERY, ...args } }) as { content: Array<{ text: string }> };
  await client.close();
  return { body: JSON.parse(r.content[0]!.text), fetchHtml, recordRequest };
}
const answers = () => vi.fn(async () => ({ url: "https://www.linkedin.com/search/results/people/", results: [HIT, { title: "Bob Stone", url: "https://www.linkedin.com/in/bob/", snippet: "Painter" }] }));

describe("LinkedIn queries in hypercrawl_search", () => {
  it("answers from LinkedIn without opening a search engine, keeping only relevant people", async () => {
    const linkedInSearch = answers();
    const { body, fetchHtml, recordRequest } = await search({ linkedInSearch });
    expect(body).toMatchObject({ results: [HIT], count: 1, provider: "linkedin" });
    expect(linkedInSearch).toHaveBeenCalledWith("people", "Jane Doe Acme", expect.any(Number));
    expect(fetchHtml).not.toHaveBeenCalled();
    expect(recordRequest).toHaveBeenCalledWith("t", "www.linkedin.com", "ok");
  });
  it("lets the free SearXNG node answer first", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "https://searx.test");
    const linkedInSearch = answers();
    const httpFetch = async () => JSON.stringify({ results: [{ url: HIT.url, title: "Jane Doe - CTO - Acme", content: "Acme" }] });
    expect((await search({ linkedInSearch, httpFetch })).body.provider).toBe("searxng");
    expect(linkedInSearch).not.toHaveBeenCalled();
    const { body, fetchHtml } = await search({ linkedInSearch, httpFetch: async () => JSON.stringify({ results: [] }) });
    expect(body.provider).toBe("linkedin");
    expect(fetchHtml).not.toHaveBeenCalled();
  });
  it("falls back to the engines when the Mac cannot answer, after one try", async () => {
    const linkedInSearch = vi.fn(async () => { throw new Error("Collector is unavailable."); });
    const { body, fetchHtml } = await search({ linkedInSearch });
    expect(linkedInSearch).toHaveBeenCalledTimes(1);
    expect(fetchHtml).toHaveBeenCalled();
    expect(body.provider).toBe("duckduckgo");
    expect(body.providerAttempts[0]).toMatchObject({ provider: "linkedin", outcome: "transport_error" });
  });
  it("leaves other queries and a named engine alone", async () => {
    const linkedInSearch = answers();
    await search({ linkedInSearch }, { query: "Jane Doe Acme" });
    await search({ linkedInSearch }, { provider: "duckduckgo" });
    expect(linkedInSearch).not.toHaveBeenCalled();
  });
});
