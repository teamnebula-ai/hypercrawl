/**
 * Snapshot reads (HYPERCRAWL_SNAPSHOT) review fix: the ladder's blocked flag reaches the
 * page-state check, as it does on the markdown read, so a block page with no status and no
 * marker phrase is refused instead of served as a snapshot.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServerDeps } from "./deps.js";
import { createServer, type ServerDeps } from "./index.js";
import { BrowserSessionStore } from "./browser-sessions.js";

afterEach(() => {
  delete process.env.HYPERCRAWL_SNAPSHOT;
  vi.unstubAllGlobals();
});

const PROSE = "The council approved the new ferry timetable on Tuesday after a long consultation with residents. ";
/** A short ordinary-looking page: what a WAF block body without a marker phrase looks like. */
const PLAIN_BLOCK = `<!doctype html><html><head><title>Shop</title></head><body><h1>Shop</h1><p>${PROSE}</p></body></html>`;
const PLAIN_ARIA = `- heading "Shop" [level=1] [ref=e1]\n- paragraph [ref=e2]: ${PROSE}`;
const CHALLENGE = "<html><head><title>Just a moment...</title></head><body><h1>Just a moment...</h1><p>Checking your browser before accessing the site.</p><div id=\"challenge-form\"></div></body></html>";

async function connect(deps: Partial<ServerDeps>) {
  process.env.HYPERCRAWL_SNAPSHOT = "1";
  const server = createServer({
    version: "test", tenantId: "t", fetchHtml: async () => "<html></html>",
    registry: { listAll: async () => [], findByDomain: async () => [], recordRequest: async () => {} } as never,
    browserSessions: new BrowserSessionStore({ open: async () => { throw new Error("no browser"); }, maxSessions: 1 }),
    authList: async () => [], authDelete: async () => 1, accountList: async () => [], accountRemove: async () => 1, doctor: async () => [],
    ...deps,
    toolsets: "",
  } as ServerDeps);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "snap-blocked", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { read: (args: Record<string, unknown>) => client.callTool({ name: "hypercrawl_read", arguments: { format: "snapshot", ...args } }), close: () => Promise.all([client.close(), server.close()]) };
}

describe("the snapshot read trusts the ladder's blocked flag", () => {
  it("refuses a page the ladder reported blocked, with no status", async () => {
    const fetchSnapshot = vi.fn(async (url: string) => ({ html: PLAIN_BLOCK, finalUrl: url, aria: PLAIN_ARIA, title: "Shop", blocked: true }));
    const c = await connect({ fetchSnapshot } as Partial<ServerDeps>);
    try {
      const r = await c.read({ url: "https://shop.test/", fetchFirst: false });
      expect(r.isError).toBe(true);
      const text = (r as { content: Array<{ text?: string }> }).content[0]!.text!;
      expect(JSON.parse(text)).toMatchObject({ blocked: true, code: "CHALLENGE", pageClass: "bot-block" });
    } finally {
      await c.close();
    }
  });

  it("serves the same page when the ladder did not report a block", async () => {
    const fetchSnapshot = vi.fn(async (url: string) => ({ html: PLAIN_BLOCK, finalUrl: url, aria: PLAIN_ARIA, title: "Shop", blocked: false }));
    const c = await connect({ fetchSnapshot } as Partial<ServerDeps>);
    try {
      const r = await c.read({ url: "https://shop.test/", fetchFirst: false });
      expect(r.isError).toBeFalsy();
    } finally {
      await c.close();
    }
  });
});

describe("deps.fetchSnapshot carries the ladder's blocked flag", () => {
  it("is blocked when every rung looked blocked", async () => {
    const renderSnapshot = vi.fn(async (url: string) => ({ html: CHALLENGE, finalUrl: url, aria: '- heading "Just a moment..." [level=1]', title: "Just a moment..." }));
    const deps = buildServerDeps({ HYPERCRAWL_CRAWL_DELAY_MS: "0" }, { version: "test", renderSnapshot: renderSnapshot as never, robotsFetch: async () => null } as never);
    const r = await deps.fetchSnapshot!("https://shop.test/b", {});
    expect(r.blocked).toBe(true);
  });

  it("is not blocked when the first rung served a real page", async () => {
    const REAL = `<html><head><title>Field notes</title></head><body><main><h1>Field notes</h1><p>${PROSE.repeat(20)}</p></main></body></html>`;
    const renderSnapshot = vi.fn(async (url: string) => ({ html: REAL, finalUrl: url, aria: '- heading "Field notes" [level=1]', title: "Field notes" }));
    const deps = buildServerDeps({ HYPERCRAWL_CRAWL_DELAY_MS: "0" }, { version: "test", renderSnapshot: renderSnapshot as never, robotsFetch: async () => null } as never);
    const r = await deps.fetchSnapshot!("https://notes.test/a", {});
    expect(r.blocked).toBe(false);
  });
});
