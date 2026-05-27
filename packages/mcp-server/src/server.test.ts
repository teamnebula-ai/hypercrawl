import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { openDb, Registry } from "@hypercrawl/registry";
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

  it("lists registered tools including hypercrawl_tools", async () => {
    const reg = new Registry(openDb(":memory:"));
    const client = await connectedClient({ fetchHtml: async () => "", registry: reg, version: "1.0.0" });
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["hypercrawl_status", "hypercrawl_crawl", "hypercrawl_tools"]));
  });
});
