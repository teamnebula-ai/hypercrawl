/**
 * Snapshot reads of pages whose CSS hides their content (Phase 8 C6): when the rendered aria
 * tree is empty but the HTML reads as a real page, the read retries a snapshot of that HTML
 * without its styles, and says so (_meta.styles = "ignored"). A page with no content in its
 * HTML is still refused as EMPTY.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, type ServerDeps } from "./index.js";
import { BrowserSessionStore } from "./browser-sessions.js";

afterEach(() => {
  delete process.env.HYPERCRAWL_SNAPSHOT;
});

const HTML = `<html><head><title>Listings</title><style>main{display:none}</style></head><body><main><h1>Bikes for sale</h1><ol>${
  Array.from({ length: 20 }, (_, i) => `<li><a href="/b/${i}">Steel touring frame number ${i}, lugged and repainted</a> $${400 + i}</li>`).join("")
}</ol></main></body></html>`;
const EMPTY_ARIA = "- generic [active]:\n  - generic:\n    - main";
const UNSTYLED_ARIA = '- main [ref=e1]:\n  - heading "Bikes for sale" [level=1] [ref=e2]\n  - link "Steel touring frame number 0, lugged and repainted" [ref=e3] [cursor=pointer]:\n    - /url: /b/0';

async function connect(extra: Partial<ServerDeps>) {
  process.env.HYPERCRAWL_SNAPSHOT = "1";
  const server = createServer({
    version: "test", tenantId: "t", fetchHtml: async () => "<html></html>",
    registry: { listAll: async () => [], findByDomain: async () => [], recordRequest: async () => {} } as never,
    browserSessions: new BrowserSessionStore({ open: async () => { throw new Error("no browser"); }, maxSessions: 1 }),
    authList: async () => [], authDelete: async () => 1, accountList: async () => [], accountRemove: async () => 1, doctor: async () => [],
    ...extra,
    toolsets: "",
  } as ServerDeps);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "snap-unstyled", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, close: () => Promise.all([client.close(), server.close()]) };
}
const textOf = (r: unknown) => ((r as { content: Array<{ text?: string }> }).content[0]?.text ?? "");

describe("snapshot reads of CSS-hidden content", () => {
  it("an empty rendered tree over real HTML is retried without styles", async () => {
    const snapshotFromHtml = vi.fn(async (_u: string, _h: string, o?: { styles?: boolean }) =>
      o?.styles === false ? { aria: UNSTYLED_ARIA, title: "Listings" } : { aria: EMPTY_ARIA, title: "Listings" });
    const c = await connect({
      fetchSnapshot: async (url: string) => ({ html: HTML, finalUrl: url, aria: EMPTY_ARIA, title: "Listings" }),
      snapshotFromHtml,
    } as Partial<ServerDeps>);
    try {
      const r = await c.client.callTool({ name: "hypercrawl_read", arguments: { url: "https://list.test/s", format: "snapshot", fetchFirst: false } });
      expect(r.isError).toBeFalsy();
      expect(textOf(r)).toContain('link "Steel touring frame number 0, lugged and repainted" @e3');
      expect((r as { _meta?: Record<string, unknown> })._meta).toMatchObject({ via: "render", styles: "ignored" });
      expect(snapshotFromHtml).toHaveBeenCalledWith("https://list.test/s", HTML, { styles: false });
    } finally {
      await c.close();
    }
  });

  it("an empty tree over HTML with no content is still EMPTY", async () => {
    const snapshotFromHtml = vi.fn(async () => ({ aria: UNSTYLED_ARIA, title: "" }));
    const bare = "<html><head><title>x</title></head><body><main></main></body></html>";
    const c = await connect({
      fetchSnapshot: async (url: string) => ({ html: bare, finalUrl: url, aria: EMPTY_ARIA, title: "x" }),
      snapshotFromHtml,
    } as Partial<ServerDeps>);
    try {
      const r = await c.client.callTool({ name: "hypercrawl_read", arguments: { url: "https://list.test/e", format: "snapshot", fetchFirst: false } });
      expect(r.isError).toBe(true);
      expect(JSON.parse(textOf(r))).toMatchObject({ code: "EMPTY" });
    } finally {
      await c.close();
    }
  });
});
