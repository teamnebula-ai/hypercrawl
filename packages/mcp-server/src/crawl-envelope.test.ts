import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./index.js";

async function crawlClient(fetchHtml: (url: string, opts?: { deadlineAt?: number; waitUntil?: string }) => Promise<string>) {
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

  it("passes budgetMs through as the page deadline", async () => {
    let deadlineAt: number | undefined;
    const started = Date.now();
    const { client, server } = await crawlClient(async (_url, opts) => {
      deadlineAt = opts?.deadlineAt;
      return "<main><h1>Doc</h1><p>enough body text</p></main>";
    });
    const res = await client.callTool({
      name: "hypercrawl_crawl",
      arguments: { url: "https://x.test/", budgetMs: 170_000 },
    });
    expect(res.isError).not.toBe(true);
    expect(deadlineAt).toBeGreaterThanOrEqual(started + 170_000);
    expect(deadlineAt!).toBeLessThanOrEqual(Date.now() + 170_000);
    await Promise.all([client.close(), server.close()]);
  });

  it("passes budgetMs through when waitUntil is explicit", async () => {
    let seen: { deadlineAt?: number; waitUntil?: string } | undefined;
    const started = Date.now();
    const { client, server } = await crawlClient(async (_url, opts) => {
      seen = opts;
      return "<main><h1>Doc</h1><p>enough body text</p></main>";
    });
    const res = await client.callTool({
      name: "hypercrawl_crawl",
      arguments: { url: "https://x.test/", budgetMs: 20_000, waitUntil: "load" },
    });
    expect(res.isError).not.toBe(true);
    expect(seen?.waitUntil).toBe("load");
    expect(seen?.deadlineAt).toBeGreaterThanOrEqual(started + 20_000);
    await Promise.all([client.close(), server.close()]);
  });

  it("keeps the 55s deadline when budgetMs is omitted", async () => {
    let deadlineAt: number | undefined;
    const started = Date.now();
    const { client, server } = await crawlClient(async (_url, opts) => {
      deadlineAt = opts?.deadlineAt;
      return "<main><h1>Doc</h1><p>enough body text</p></main>";
    });
    const res = await client.callTool({
      name: "hypercrawl_crawl",
      arguments: { url: "https://x.test/" },
    });
    expect(res.isError).not.toBe(true);
    const span = (deadlineAt ?? 0) - started;
    expect(span).toBeGreaterThanOrEqual(54_000);
    expect(span).toBeLessThanOrEqual(56_000);
    await Promise.all([client.close(), server.close()]);
  });

  it("rejects a crawl budget above 170s", async () => {
    const { client, server } = await crawlClient(async () => "<main><h1>Doc</h1></main>");
    const res = await client.callTool({
      name: "hypercrawl_crawl",
      arguments: { url: "https://x.test/", budgetMs: 180_000 },
    });
    expect(res.isError).toBe(true);
    await Promise.all([client.close(), server.close()]);
  });
});
