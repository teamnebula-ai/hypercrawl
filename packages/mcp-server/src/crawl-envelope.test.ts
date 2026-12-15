import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./index.js";

async function crawlClient(fetchHtml: (url: string, opts?: { deadlineAt?: number | null; waitUntil?: string }) => Promise<string>) {
  const server = createServer({
    version: "test",
    tenantId: "t",
    registry: { recordRequest: async () => undefined } as never,
    fetchHtml,
  });
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, server };
}

describe("hypercrawl_crawl fetch-error envelopes (#230)", () => {
  it("maps DNS failures to UNREACHABLE instead of a raw Playwright string", async () => {
    const server = createServer({
      version: "test",
      tenantId: "t",
      registry: { recordRequest: async () => undefined } as never,
      fetchHtml: async () => {
        throw new Error("page.goto: net::ERR_NAME_NOT_RESOLVED at https://gone.test/");
      },
    });
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const res = await client.callTool({
      name: "hypercrawl_crawl",
      arguments: { url: "https://gone.test/" },
    });
    expect(res.isError).toBe(true);
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    const body = JSON.parse(text) as { code: string; retryable: boolean; blocked: boolean };
    expect(body).toMatchObject({ code: "UNREACHABLE", retryable: true, blocked: true });
    await Promise.all([client.close(), server.close()]);
  });

  it("does not list budgetMs, raises a short one, and keeps a longer one", async () => {
    const seen: Array<number | null | undefined> = [];
    const { client, server } = await crawlClient(async (_url, opts) => {
      seen.push(opts?.deadlineAt);
      return "<main><h1>Doc</h1><p>enough body text</p></main>";
    });
    const listed = await client.listTools();
    const crawl = listed.tools.find((tool) => tool.name === "hypercrawl_crawl");
    expect(crawl?.inputSchema.properties).not.toHaveProperty("budgetMs");

    const started = Date.now();
    const plain = await client.callTool({ name: "hypercrawl_crawl", arguments: { url: "https://x.test/" } });
    const short = await client.callTool({
      name: "hypercrawl_crawl",
      arguments: { url: "https://x.test/", budgetMs: 15_000 },
    });
    const long = await client.callTool({
      name: "hypercrawl_crawl",
      arguments: { url: "https://x.test/", budgetMs: 120_000 },
    });
    expect(plain.isError).not.toBe(true);
    expect(short.isError).not.toBe(true);
    expect(long.isError).not.toBe(true);
    // No caller budget: the default page budget (HYPERCRAWL_PAGE_BUDGET_MS, 30s) is the page clock.
    expect(seen[0]).toBeGreaterThanOrEqual(started + 30_000);
    expect(seen[0]!).toBeLessThanOrEqual(Date.now() + 30_000);
    expect(seen[1]).toBeGreaterThanOrEqual(started + 45_000);
    expect(seen[1]!).toBeLessThanOrEqual(Date.now() + 45_000);
    expect(seen[2]).toBeGreaterThanOrEqual(started + 120_000);
    await Promise.all([client.close(), server.close()]);
  });
});
