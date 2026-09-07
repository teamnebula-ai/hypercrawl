import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Registry } from "@hypercrawl/registry";
import { BrowserSessionStore } from "./browser-sessions.js";
import { createServer } from "./index.js";

async function connectedClient(store: BrowserSessionStore) {
  const server = createServer({
    fetchHtml: async () => "",
    registry: new Registry(),
    tenantId: "r2h-linkedin",
    version: "test",
    browserSessions: store,
  } as never);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "http-request", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
}

function textOf(result: unknown): string {
  const blocks = (result as { content?: unknown }).content as Array<{
    type: string;
    text?: string;
  }>;
  return blocks.find((block) => block.type === "text")?.text ?? "";
}

describe("HTTP browser session lifetime", () => {
  it("registers request-scoped MCP servers against one shared browser store", async () => {
    const store = new BrowserSessionStore({
      open: async () => ({
        drivable: { page: {} as never, close: async () => {} },
        driver: {
          currentUrl: () => "https://api.ipify.org/?format=json",
          navigate: async () => ({ ok: true, detail: "navigated" }),
        } as never,
      }),
    });
    const sessionId = await store.open({});
    const first = await connectedClient(store);
    const second = await connectedClient(store);

    try {
      const [firstListed, secondListed] = await Promise.all([
        first.client.callTool({ name: "hypercrawl_browser_list", arguments: {} }),
        second.client.callTool({ name: "hypercrawl_browser_list", arguments: {} }),
      ]);

      expect(JSON.parse(textOf(firstListed))).toEqual([expect.objectContaining({ id: sessionId })]);
      expect(JSON.parse(textOf(secondListed))).toEqual([expect.objectContaining({ id: sessionId })]);
    } finally {
      await first.client.close();
      await second.client.close();
      await first.server.close();
      await second.server.close();
      await store.closeAll();
    }
  });
});
