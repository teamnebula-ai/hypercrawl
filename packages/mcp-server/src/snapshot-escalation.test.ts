/**
 * Snapshot reads (HYPERCRAWL_SNAPSHOT) climb the same ladder as markdown reads (Phase 8 C6):
 *  - fetch first: a plain GET that reads as a real page is served without a render (its
 *    snapshot taken from the fetched HTML); a blocked or thin fetch falls through to render;
 *  - the render rungs: direct, then the residential proxy, then the managed unblocker, each
 *    tried only when the one before looks blocked. The snapshot is the winning render's own
 *    aria tree; HTML from a rung without a browser (unblocker) gets one from its HTML.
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

const REAL = `<html><head><title>Field notes</title></head><body><main><h1>Field notes</h1><p>${"The survey counted forty-two herons along the estuary. ".repeat(30)}</p></main></body></html>`;
const ARIA = '- main [ref=e1]:\n  - heading "Field notes" [level=1] [ref=e2]\n  - paragraph [ref=e3]: The survey counted forty-two herons along the estuary.';
const CHALLENGE = "<html><head><title>Just a moment...</title></head><body><h1>Just a moment...</h1><p>Checking your browser before accessing the site.</p><div id=\"challenge-form\"></div></body></html>";
const CHALLENGE_ARIA = '- heading "Just a moment..." [level=1] [ref=e1]';

const doc = (html: string) => ({ html, status: 200, contentType: "text/html" });
const textOf = (r: unknown) => ((r as { content: Array<{ text?: string }> }).content[0]?.text ?? "");
const metaOf = (r: unknown) => (r as { _meta?: Record<string, unknown> })._meta ?? {};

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
  const client = new Client({ name: "snap-escalation", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { read: (args: Record<string, unknown>) => client.callTool({ name: "hypercrawl_read", arguments: { format: "snapshot", ...args } }), close: () => Promise.all([client.close(), server.close()]) };
}

describe("snapshot reads fetch first, like markdown reads", () => {
  it("serves a page whose plain fetch reads as real from the fetched HTML, without a render", async () => {
    const fetchSnapshot = vi.fn(async (url: string) => ({ html: REAL, finalUrl: url, aria: ARIA, title: "Field notes" }));
    const fetchPlain = vi.fn(async () => doc(REAL));
    const snapshotFromHtml = vi.fn(async () => ({ aria: ARIA, title: "Field notes" }));
    const c = await connect({ fetchSnapshot, fetchPlain, snapshotFromHtml } as Partial<ServerDeps>);
    try {
      const r = await c.read({ url: "https://notes.test/a" });
      expect(r.isError).toBeFalsy();
      expect(textOf(r)).toContain("# Field notes");
      expect(metaOf(r)).toMatchObject({ via: "fetch" });
      expect(fetchPlain).toHaveBeenCalledTimes(1);
      expect(snapshotFromHtml).toHaveBeenCalledWith("https://notes.test/a", REAL);
      expect(fetchSnapshot).not.toHaveBeenCalled();
    } finally {
      await c.close();
    }
  });

  it("renders when the plain fetch is a challenge page, and says why", async () => {
    const fetchSnapshot = vi.fn(async (url: string) => ({ html: REAL, finalUrl: url, aria: ARIA, title: "Field notes" }));
    const c = await connect({ fetchSnapshot, fetchPlain: async () => doc(CHALLENGE), snapshotFromHtml: async () => ({ aria: CHALLENGE_ARIA, title: "" }) } as Partial<ServerDeps>);
    try {
      const r = await c.read({ url: "https://notes.test/b" });
      expect(r.isError).toBeFalsy();
      expect(metaOf(r)).toMatchObject({ via: "render" });
      expect(String(metaOf(r).fetchFirst)).toMatch(/CHALLENGE|rejected|blocked/i);
      expect(fetchSnapshot).toHaveBeenCalledTimes(1);
    } finally {
      await c.close();
    }
  });

  it("fetchFirst=false and an explicit waitUntil always render", async () => {
    const fetchSnapshot = vi.fn(async (url: string) => ({ html: REAL, finalUrl: url, aria: ARIA, title: "Field notes" }));
    const fetchPlain = vi.fn(async () => doc(REAL));
    const c = await connect({ fetchSnapshot, fetchPlain, snapshotFromHtml: async () => ({ aria: ARIA, title: "" }) } as Partial<ServerDeps>);
    try {
      expect(metaOf(await c.read({ url: "https://notes.test/c", fetchFirst: false }))).toMatchObject({ via: "render" });
      expect(metaOf(await c.read({ url: "https://notes.test/d", waitUntil: "load" }))).toMatchObject({ via: "render" });
      expect(fetchPlain).not.toHaveBeenCalled();
    } finally {
      await c.close();
    }
  });
});

describe("snapshot reads climb the render rungs, like markdown reads", () => {
  it("a blocked direct render escalates to the residential proxy; the snapshot is the proxy render's", async () => {
    const calls: Array<string | undefined> = [];
    const renderSnapshot = vi.fn(async (url: string, opts?: { proxy?: string }) => {
      calls.push(opts?.proxy);
      return opts?.proxy
        ? { html: REAL, finalUrl: url, aria: ARIA, title: "Field notes" }
        : { html: CHALLENGE, finalUrl: url, aria: CHALLENGE_ARIA, title: "Just a moment..." };
    });
    const deps = buildServerDeps(
      { HYPERCRAWL_CRAWL_DELAY_MS: "0", HYPERCRAWL_RESIDENTIAL_PROXY: "http://proxy.example:8080" },
      { version: "test", renderSnapshot: renderSnapshot as never, robotsFetch: async () => null } as never,
    );
    expect(deps.fetchSnapshot).toBeDefined();
    const r = await deps.fetchSnapshot!("https://notes.test/p", {});
    expect(calls).toEqual([undefined, "http://proxy.example:8080"]);
    expect(r.aria).toBe(ARIA);
    expect(r.html).toBe(REAL);
  });

  it("HTML from the unblocker (no browser) gets its snapshot from that HTML", async () => {
    const renderSnapshot = vi.fn(async (url: string) => ({ html: CHALLENGE, finalUrl: url, aria: CHALLENGE_ARIA, title: "Just a moment..." }));
    const snapshotFromHtml = vi.fn(async () => ({ aria: ARIA, title: "Field notes" }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(REAL)));
    const deps = buildServerDeps(
      { HYPERCRAWL_CRAWL_DELAY_MS: "0", HYPERCRAWL_IPROYAL_PAUSED: "1", HYPERCRAWL_UNBLOCKER_PROVIDER: "scrapingbee", HYPERCRAWL_UNBLOCKER_API_KEY: "k" },
      { version: "test", renderSnapshot: renderSnapshot as never, snapshotFromHtml, robotsFetch: async () => null } as never,
    );
    const r = await deps.fetchSnapshot!("https://notes.test/u", {});
    expect(r.html).toBe(REAL);
    expect(r.aria).toBe(ARIA);
    expect(snapshotFromHtml).toHaveBeenCalledWith("https://notes.test/u", REAL);
  });

  it("an injected fetchHtml (tests, custom pipelines) leaves the snapshot read on its default fetcher", () => {
    const deps = buildServerDeps({}, { version: "test", fetchHtml: async () => "<html></html>" });
    expect(deps.fetchSnapshot).toBeUndefined();
  });
});
