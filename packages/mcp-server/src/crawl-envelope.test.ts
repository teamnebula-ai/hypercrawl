import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./index.js";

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
});
