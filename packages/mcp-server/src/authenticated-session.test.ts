import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Registry } from "@hypercrawl/registry";
import { createServer } from "./index.js";

describe("authenticated MCP sessions", () => {
  it("passes the stored session to the DOM agent", async () => {
    const storageState = { cookies: [{ name: "li_at", value: "session" }], origins: [] };
    const resolveStorageState = vi.fn(async () => storageState);
    const runAgent = vi.fn(async () => ({
      transcript: [],
      finalUrl: "https://www.linkedin.com/developers/apps",
      finalMarkdown: "My apps",
      stoppedReason: "finished" as const,
      steps: 1,
      usdSpent: 0,
    }));
    const server = createServer({
      fetchHtml: async () => "",
      registry: new Registry(),
      tenantId: "local",
      version: "test",
      runAgent,
      resolveStorageState,
    } as never);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    await client.callTool({
      name: "hypercrawl_agent",
      arguments: {
        url: "https://www.linkedin.com/developers/apps",
        goal: "Read the app list",
        allowActions: ["read_page"],
      },
    });

    expect(resolveStorageState).toHaveBeenCalledWith("https://www.linkedin.com/developers/apps");
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ storageState }));
    await client.close();
  });
});
