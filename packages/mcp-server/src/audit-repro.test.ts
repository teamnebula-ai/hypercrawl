import { describe, it, expect } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerSiteTools, classifyCrawlBody, classifyCrawlError } from "./site-tools.js";

// TMN-1813 audit repro — the 2026-09-29 outbound lead audit could not verify
// live evidence through three failure modes, and the audit had to mark rows as
// "unverified" even when the source fields carried real signals. Each `it`
// below replays one of the three failure modes end-to-end through the MCP
// crawl surface and asserts the fix: a caller can now filter on the structured
// code instead of grepping a stringy error.
//
// AC 5 verbatim: "Add regression coverage for provider challenge, alternate-
// provider failure, direct-site block, and successful fallback cases."
//
// These are cheap in-memory tests, not e2e against a real browser — the point
// is to lock the envelope contract, not to reproduce the network conditions.

async function connect(fetchHtml: (url: string) => Promise<string>) {
  const server = new McpServer({ name: "audit-repro", version: "0" });
  registerSiteTools(server, { fetchHtml, registry: { recordRequest: async () => undefined }, tenantId: "t" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parse(res: any) { return JSON.parse(res.content[0].text); }

describe("2026-09-29 audit repro (TMN-1813)", () => {
  it("failure mode 1: DDG-style challenge is surfaced as CHALLENGE, not empty", async () => {
    // Before the fix: hypercrawl_search returned {results: []} whether DDG
    // served an interstitial or genuinely had no hits, so the audit could not
    // tell them apart. After the fix: an interstitial trip on the seed URL
    // surfaces CHALLENGE via the crawl envelope, and #276 does the same on
    // the search side (asserted separately in site-tools.test.ts).
    const client = await connect(async () => { throw new Error("provider returned a challenge/interstitial"); });
    const out = parse(await client.callTool({ name: "hypercrawl_map", arguments: { url: "https://blocked.test/" } }));
    expect(out.blocked).toBe(true);
    expect(out.code).toBe("CHALLENGE");
    expect(out.retryable).toBe(true);
  });

  it("failure mode 2: alternate-provider 5xx becomes distinguishable in the envelope", async () => {
    // Before the fix: an upstream 5xx dropped to a raw throw the audit read as
    // "unverified with no reason". After the fix: TIMEOUT + retryable=true so
    // a caller can retry with a fresh exit, while BLOCKED_403 stays terminal.
    const client = await connect(async () => { throw new Error("Timeout 30000ms exceeded — upstream 503"); });
    const out = parse(await client.callTool({ name: "hypercrawl_map", arguments: { url: "https://alt.test/" } }));
    expect(out.code).toBe("TIMEOUT");
    expect(out.retryable).toBe(true);
  });

  it("failure mode 3: direct-site block is distinguishable from empty content", async () => {
    // Before the fix: /v1/crawl returned {url, markdown: ""} whether the page
    // was empty or served a JS challenge. After the fix: an interstitial trips
    // CHALLENGE and an empty page trips EMPTY, so the audit can now say WHY a
    // row was unverified. Tests the classifier directly because that is the
    // contract /v1/crawl and the crawl envelope share.
    const challenge = classifyCrawlBody("<html><body>Please complete the captcha to continue</body></html>");
    expect(challenge?.code).toBe("CHALLENGE");
    expect(challenge?.retryable).toBe(true);
    const empty = classifyCrawlBody("<html><body></body></html>");
    expect(empty?.code).toBe("EMPTY");
    expect(empty?.retryable).toBe(false);
    // A page with real content returns undefined — the body IS the answer.
    expect(classifyCrawlBody("<h1>Acme</h1><p>hiring engineers</p>")).toBeUndefined();
    // The audit's DNS-fail rows now surface as UNREACHABLE instead of dropping
    // into a stringy "unverified" bucket.
    expect(classifyCrawlError(new Error("getaddrinfo ENOTFOUND gone.test")).code).toBe("UNREACHABLE");
  });

  it("successful fallback: an accessible seed still returns usable evidence (AC 3)", async () => {
    // Every failure mode above must not tank the success path. A crawl that
    // reaches the site and gets a real page returns pages[0].markdown with
    // the content, unchanged from before the fix.
    const client = await connect(async (url) =>
      url === "https://good.test/"
        ? "<h1>Acme</h1><p>we are hiring senior backend engineers</p>"
        : "",
    );
    const out = parse(await client.callTool({ name: "hypercrawl_crawl_site", arguments: { url: "https://good.test/", maxPages: 1 } }));
    expect(out.pages[0].ok).toBe(true);
    expect(out.pages[0].markdown).toContain("hiring");
    // No envelope on a successful crawl.
    expect(out.blocked).toBeUndefined();
    expect(out.code).toBeUndefined();
  });
});
