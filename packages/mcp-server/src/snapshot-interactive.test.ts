/**
 * Interactive-only snapshot reads (HYPERCRAWL_SNAPSHOT, Phase 8 C6): hypercrawl_read
 * format=snapshot interactive:true and hypercrawl_act action=observe interactive:true.
 * Flag-gated: the default surface is the golden (snapshot-verbs.test.ts).
 */
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, type ServerDeps } from "./index.js";
import { BrowserSessionStore } from "./browser-sessions.js";
import { FACADES, routeToolCall } from "./toolsets.js";

afterEach(() => {
  delete process.env.HYPERCRAWL_SNAPSHOT;
});

const HTML = `<html><head><title>Shop</title></head><body><main><h1>Shop</h1><p>${"Fresh bread every morning. ".repeat(30)}</p></main></body></html>`;
const ARIA = [
  "- main [ref=e1]:",
  "  - heading \"Shop\" [level=1] [ref=e2]",
  "  - paragraph [ref=e3]: Fresh bread every morning.",
  "  - link \"Order bread\" [ref=e4] [cursor=pointer]:",
  "    - /url: /order",
  "  - textbox \"Search\" [ref=e5]",
].join("\n");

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
  const client = new Client({ name: "snap-interactive", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, close: () => Promise.all([client.close(), server.close()]) };
}
const textOf = (r: unknown) => ((r as { content: Array<{ text?: string }> }).content[0]?.text ?? "");

describe("flag on: interactive snapshots", () => {
  it("the read and act verbs declare interactive; the read routes it to the snapshot read", async () => {
    process.env.HYPERCRAWL_SNAPSHOT = "1";
    for (const name of ["hypercrawl_read", "hypercrawl_act"]) {
      const f = FACADES.find((x) => x.name === name)!;
      expect(Object.keys(f.flagged?.()?.shape ?? {}), name).toContain("interactive");
    }
    const route = routeToolCall("hypercrawl_read", { url: "https://e.test/", format: "snapshot", interactive: true });
    expect(route && "tool" in route ? [route.tool, route.args] : route).toEqual(["hypercrawl_crawl_snapshot", { url: "https://e.test/", interactive: true }]);
  });

  it("format=snapshot interactive:true returns controls and headings only", async () => {
    const c = await connect({ fetchSnapshot: async (url: string) => ({ html: HTML, finalUrl: url, aria: ARIA, title: "Shop" }) });
    try {
      const r = await c.client.callTool({ name: "hypercrawl_read", arguments: { url: "https://e.test/a", format: "snapshot", interactive: true, fetchFirst: false } });
      expect(r.isError).toBeFalsy();
      const t = textOf(r);
      expect(t).toMatch(/^snapshotId: r[0-9a-f]{10} · https:\/\/e\.test\/a · 3 lines · 2 refs/);
      expect(t).toContain('link "Order bread" @e4');
      expect(t).toContain('textbox "Search" @e5');
      expect(t).not.toContain("Fresh bread every morning");
      expect((r as { _meta?: Record<string, unknown> })._meta).toMatchObject({ interactive: true });
    } finally {
      await c.close();
    }
  });

  it("without interactive the read is the full text", async () => {
    const c = await connect({ fetchSnapshot: async (url: string) => ({ html: HTML, finalUrl: url, aria: ARIA, title: "Shop" }) });
    try {
      const r = await c.client.callTool({ name: "hypercrawl_read", arguments: { url: "https://e.test/a", format: "snapshot", fetchFirst: false } });
      expect(textOf(r)).toContain("Fresh bread every morning");
    } finally {
      await c.close();
    }
  });
});
