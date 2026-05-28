import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { openDb, Registry } from "@hypercrawl/registry";
import type { Template } from "@hypercrawl/shared";
import { createServer } from "./index.js";

async function connectedClient(deps: Parameters<typeof createServer>[0]) {
  const server = createServer(deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

describe("createServer", () => {
  it("exposes hypercrawl_status reporting the version", async () => {
    const reg = new Registry(openDb(":memory:"));
    const client = await connectedClient({ fetchHtml: async () => "<html></html>", registry: reg, version: "9.9.9" });
    const res = await client.callTool({ name: "hypercrawl_status", arguments: {} });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    expect(text).toContain("9.9.9");
  });

  it("hypercrawl_crawl returns markdown for the fetched page", async () => {
    const reg = new Registry(openDb(":memory:"));
    const client = await connectedClient({
      fetchHtml: async () => "<main><h1>Doc</h1><p>body</p></main>",
      registry: reg,
      version: "1.0.0",
    });
    const res = await client.callTool({ name: "hypercrawl_crawl", arguments: { url: "https://x.test" } });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    expect(text).toContain("# Doc");
  });

  it("lists all 6 registered tools", async () => {
    const reg = new Registry(openDb(":memory:"));
    const client = await connectedClient({ fetchHtml: async () => "", registry: reg, version: "1.0.0" });
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "hypercrawl_status",
        "hypercrawl_crawl",
        "hypercrawl_tools",
        "hypercrawl_extract",
        "hypercrawl_generate",
        "hypercrawl_cookie_sync",
      ]),
    );
  });

  it("hypercrawl_generate runs the injected generator and persists tools to the registry", async () => {
    const reg = new Registry(openDb(":memory:"));
    const now = "2026-05-27T00:00:00.000Z";
    const fakeTemplate: Template = {
      domain: "www.reddit.com",
      url_pattern: "www.reddit.com/r/news/",
      template_version: "1.0.0",
      version: 1,
      hit_count: 0,
      created_at: now,
      updated_at: now,
      tools: [
        {
          name: "reddit_extract_posts",
          description: "Extract posts.",
          inputSchema: { type: "object", properties: {}, required: [] },
          _ghost_meta: {
            domain: "www.reddit.com",
            url_pattern: "www.reddit.com/r/news/",
            type: "extract",
            version: 1,
            generated_at: now,
            selectors: {
              title: { primary: { method: "by_context", selector: "h3", confidence: 0.9 }, fallbacks: [] },
            },
          },
        },
      ],
    };
    const client = await connectedClient({
      fetchHtml: async () => "<main><h3>Post</h3></main>",
      registry: reg,
      version: "1.0.0",
      generate: async () => fakeTemplate,
    });
    const res = await client.callTool({
      name: "hypercrawl_generate",
      arguments: { url: "https://www.reddit.com/r/news/" },
    });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    expect(text).toContain("reddit_extract_posts");
    expect(reg.findByDomain("www.reddit.com")).toHaveLength(1);
  });

  it("hypercrawl_cookie_sync returns the cookies pulled via getCookies", async () => {
    const reg = new Registry(openDb(":memory:"));
    const client = await connectedClient({
      fetchHtml: async () => "",
      registry: reg,
      version: "1.0.0",
      getCookies: async (domain) => [
        { name: "session", value: "abc", domain, path: "/" },
        { name: "csrf", value: "xyz", domain, path: "/" },
      ],
    });
    const res = await client.callTool({ name: "hypercrawl_cookie_sync", arguments: { domain: "github.com" } });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    expect(text).toContain("github.com");
    expect(text).toContain("2");
    expect(text).toContain("session");
    expect(text).toContain("csrf");
  });

  it("hypercrawl_cookie_sync returns isError when no bridge is configured", async () => {
    const reg = new Registry(openDb(":memory:"));
    const client = await connectedClient({
      fetchHtml: async () => "",
      registry: reg,
      version: "1.0.0",
    });
    const res = await client.callTool({ name: "hypercrawl_cookie_sync", arguments: { domain: "github.com" } });
    expect(res.isError).toBe(true);
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    expect(text).toMatch(/bridge/i);
  });
});
