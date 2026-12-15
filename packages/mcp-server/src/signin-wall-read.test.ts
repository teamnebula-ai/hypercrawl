/**
 * Phase 8 F1: a sign-in-shaped page is AUTH_WALL on every read path (the one classifier,
 * classifyCrawlBody / classifyPageState, the markdown read and REST /v1/crawl), not content.
 * Synthetic pages.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, type ServerDeps } from "./index.js";
import { buildRestFacadeDeps } from "./rest-wiring.js";
import { classifyCrawlBody, classifyPageState } from "./site-tools.js";

const SIGN_IN = `<!doctype html><html><head><title>Shop | Account</title></head><body><main><h1>Sign in / Register</h1>
<form><input type="text" placeholder="Email or phone number"><button>Continue</button></form>
<ul><li>All data is safeguarded</li><li>Free returns within 90 days</li></ul></main><footer><p>Help centre</p><p>Terms of use</p></footer></body></html>`;

describe("the read classifier", () => {
  it("refuses an identifier-first sign-in page as AUTH_WALL (rendered and plain)", () => {
    for (const rendered of [true, false]) {
      expect(classifyCrawlBody(SIGN_IN, { url: "https://shop.test/", rendered, status: 200 })).toMatchObject({ code: "AUTH_WALL", pageClass: "auth-wall" });
      expect(classifyPageState(SIGN_IN, { url: "https://shop.test/", rendered, status: 200 }).state).toBe("blocked");
    }
  });
});

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); });

const deps = (): ServerDeps => ({
  version: "test", tenantId: "t",
  registry: { recordRequest: async () => undefined },
  fetchHtml: async () => SIGN_IN,
  fetchPage: async () => ({ html: SIGN_IN, blocked: false, status: 200 }),
}) as unknown as ServerDeps;

describe("read paths", () => {
  it("hypercrawl_crawl refuses the sign-in page as AUTH_WALL", async () => {
    const server = createServer(deps());
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "signin", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    closers.push(() => Promise.all([client.close(), server.close()]));
    const res = (await client.callTool({ name: "hypercrawl_crawl", arguments: { url: "https://shop.test/", fetchFirst: false } })) as {
      isError?: boolean; content: Array<{ text?: string }>;
    };
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0]!.text!)).toMatchObject({ code: "AUTH_WALL", pageClass: "auth-wall" });
  });

  it("REST /v1/crawl refuses it the same way", async () => {
    const rest = buildRestFacadeDeps(deps(), {});
    expect(await rest.crawl("https://shop.test/", {})).toMatchObject({ blocked: true, code: "AUTH_WALL" });
  });
});
