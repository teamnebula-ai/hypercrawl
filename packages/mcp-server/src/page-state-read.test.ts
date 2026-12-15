/**
 * Phase 8 F1: one page-state classifier on every read path, fed the HTTP status and the
 * escalation ladder's blocked flag. Synthetic pages, hand-written.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createServer, type ServerDeps } from "./index.js";
import { buildRestFacadeDeps } from "./rest-wiring.js";
import { classifyCrawlBody, classifyPageState, fetchCrawlPage } from "./site-tools.js";
import { registerSnapshotRead } from "./snapshot-read.js";

const PROSE = "The council approved the new ferry timetable on Tuesday after a long consultation with residents. ";
const ARTICLE = `<!doctype html><html><head><title>Ferry timetable approved</title></head><body><main><article><h1>Ferry timetable approved</h1>${Array.from({ length: 8 }, () => `<p>${PROSE.repeat(2)}</p>`).join("")}</article></main></body></html>`;
/** A short ordinary-looking page: what a WAF 403 body without a marker phrase looks like. */
const PLAIN_403 = `<!doctype html><html><head><title>Shop</title></head><body><h1>Shop</h1><p>${PROSE}</p></body></html>`;
/** A vendor challenge whose body has no text at all (no marker phrase, empty markdown). */
const SILENT_CHALLENGE = `<!doctype html><html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></body></html>`;
const SHELL = `<!doctype html><html><head><title>App</title><script type="module" src="/assets/index-abc.js"></script><script type="module" src="/assets/vendor-def.js"></script></head><body><noscript>You need to enable JavaScript to run this app.</noscript><div id="root"></div></body></html>`;
const SERVER_ERROR = `<!doctype html><html><head><title>Error</title></head><body><h1>503 Service Unavailable</h1></body></html>`;
const UNSUPPORTED = `<!doctype html><html><head><title>Unsupported client</title></head><body><h1>Please update your browser</h1><p>It seems you are using an old or unsupported browser. To continue, update to a recent version.</p></body></html>`;
const BANNER_DOCS = `<!doctype html><html><head><title>Guide</title></head><body><div class="banner">This browser is no longer supported. Upgrade to a newer browser.</div><main><h1>Guide</h1>${Array.from({ length: 8 }, () => `<p>${PROSE.repeat(2)}</p>`).join("")}</main></body></html>`;
const RICH_WITH_MARKER = `<!doctype html><html><head><title>Sneakers</title></head><body><main><h1>Sneakers</h1>${Array.from({ length: 8 }, () => `<p>${PROSE.repeat(2)}</p>`).join("")}</main><div hidden><form><p>Please complete the captcha</p></form></div></body></html>`;

describe("classifyCrawlBody with the HTTP status and the ladder's blocked flag", () => {
  it("refuses a 403 body that has no marker phrase", () => {
    expect(classifyCrawlBody(PLAIN_403, { status: 200 })).toBeUndefined();
    expect(classifyCrawlBody(PLAIN_403, { status: 403 })).toMatchObject({ code: "BLOCKED_403", pageClass: "bot-block" });
  });
  it("reports 429 as BLOCKED_429", () => {
    expect(classifyCrawlBody(PLAIN_403, { status: 429 })).toMatchObject({ code: "BLOCKED_429", retryable: true, pageClass: "bot-block" });
  });
  it("a silent vendor challenge is a bot block, not EMPTY", () => {
    const e = classifyCrawlBody(SILENT_CHALLENGE, { status: 403 });
    expect(e?.pageClass).toBe("bot-block");
    expect(e?.code).not.toBe("EMPTY");
  });
  it("trusts the ladder's blocked flag when the status was lost", () => {
    expect(classifyCrawlBody(PLAIN_403)).toBeUndefined();
    expect(classifyCrawlBody(PLAIN_403, { blocked: true })).toMatchObject({ code: "CHALLENGE", pageClass: "bot-block" });
    // A ladder "block" that was only a contentless shell stays a shell, not a bot block.
    expect(classifyCrawlBody(SHELL, { blocked: true })?.pageClass).toBe("app-shell");
  });
  it("keeps a 503 server-error page UNREACHABLE", () => {
    expect(classifyCrawlBody(SERVER_ERROR, { status: 503 })).toMatchObject({ code: "UNREACHABLE" });
  });
  it("refuses a short unsupported-browser interstitial but not a docs page with a banner", () => {
    expect(classifyCrawlBody(UNSUPPORTED, { status: 200 })).toMatchObject({ code: "CHALLENGE", pageClass: "bot-block" });
    expect(classifyCrawlBody(BANNER_DOCS, { status: 200 })).toBeUndefined();
  });
  it("does not let a marker phrase in a hidden form refuse a page full of prose", () => {
    expect(classifyCrawlBody(RICH_WITH_MARKER, { status: 200 })).toBeUndefined();
  });
});

describe("classifyPageState", () => {
  it("folds every verdict into content | blocked | app_shell | empty with a reason", () => {
    expect(classifyPageState(ARTICLE, { status: 200 })).toEqual({ state: "content", reason: "content" });
    expect(classifyPageState(PLAIN_403, { status: 403 })).toMatchObject({ state: "blocked", reason: "BLOCKED_403:bot-block", envelope: { code: "BLOCKED_403" } });
    expect(classifyPageState(SHELL, { status: 200 })).toMatchObject({ state: "app_shell" });
    expect(classifyPageState("<html><body></body></html>", { status: 200 })).toMatchObject({ state: "empty" });
    expect(classifyPageState(SERVER_ERROR, { status: 503 })).toMatchObject({ state: "empty" });
  });
});

describe("fetchCrawlPage", () => {
  it("returns the fetcher's status and blocked flag with the body", async () => {
    const page = await fetchCrawlPage(async () => ({ html: PLAIN_403, status: 403, blocked: true }), "https://shop.test/", { deadlineAt: 60_000, now: () => 0 });
    expect(page).toEqual({ html: PLAIN_403, status: 403, blocked: true });
  });
  it("does not re-render a silent challenge with load", async () => {
    const waits: Array<string | undefined> = [];
    await fetchCrawlPage(async (_u, o) => { waits.push(o?.waitUntil); return { html: SILENT_CHALLENGE, status: 403, blocked: true }; }, "https://shop.test/", { deadlineAt: 60_000, now: () => 0 });
    expect(waits).toEqual([undefined]);
  });
});

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); });

function deps(extra: Partial<ServerDeps>): ServerDeps {
  return {
    version: "test", tenantId: "t",
    registry: { recordRequest: async () => undefined } as unknown as ServerDeps["registry"],
    fetchHtml: async () => PLAIN_403,
    ...extra,
  } as ServerDeps;
}

async function connect(server: McpServer) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "page-state", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  closers.push(() => Promise.all([client.close(), server.close()]));
  return client;
}

const bodyOf = (r: unknown) => JSON.parse(((r as { content: Array<{ text: string }> }).content[0]!.text)) as Record<string, unknown>;

describe("hypercrawl_crawl render path", () => {
  it("refuses a 403 the ladder reported, even when the body has no marker phrase", async () => {
    const client = await connect(createServer(deps({ fetchPage: async () => ({ html: PLAIN_403, blocked: true, status: 403, via: "direct" }) })));
    const res = await client.callTool({ name: "hypercrawl_crawl", arguments: { url: "https://shop.test/item", fetchFirst: false } });
    expect(res.isError).toBe(true);
    expect(bodyOf(res)).toMatchObject({ blocked: true, code: "BLOCKED_403", pageClass: "bot-block" });
  });
  it("serves the same body when the ladder saw a 200", async () => {
    const client = await connect(createServer(deps({ fetchPage: async () => ({ html: ARTICLE, blocked: false, status: 200, via: "direct" }) })));
    const res = await client.callTool({ name: "hypercrawl_crawl", arguments: { url: "https://shop.test/item", fetchFirst: false } });
    expect(res.isError).toBeFalsy();
  });
});

describe("REST /v1/crawl", () => {
  it("refuses a 403 the ladder reported", async () => {
    const rest = buildRestFacadeDeps(deps({ fetchPage: async () => ({ html: PLAIN_403, blocked: true, status: 403, via: "direct" }) }), {});
    const out = (await rest.crawl("https://shop.test/item", {})) as { blocked?: boolean; code?: string };
    expect(out).toMatchObject({ blocked: true, code: "BLOCKED_403" });
  });
});

describe("snapshot read", () => {
  it("refuses a 403 document by its status", async () => {
    const server = new McpServer({ name: "t", version: "0" });
    registerSnapshotRead(server, {
      fetchSnapshot: async (url) => ({ html: PLAIN_403, finalUrl: url, aria: "- heading \"Shop\" [level=1]\n- paragraph: Shop text", title: "Shop", status: 403 }),
    });
    const client = await connect(server);
    const res = await client.callTool({ name: "hypercrawl_crawl_snapshot", arguments: { url: "https://shop.test/item" } });
    expect(res.isError).toBe(true);
    expect(bodyOf(res)).toMatchObject({ blocked: true, code: "BLOCKED_403" });
  });
});
