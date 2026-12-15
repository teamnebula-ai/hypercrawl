/**
 * hypercrawl_act action=script: runs a named action script (P7.3) in an open
 * browser session through the script runtime. Dry run unless confirm:true;
 * confirm:true needs the verb-level idempotencyKey; LinkedIn hosts are refused
 * unless the owner sets HYPERCRAWL_LINKEDIN_ACT=1.
 *
 * Real Chromium against the loopback fixture microblog; nothing leaves 127.0.0.1.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Browser } from "playwright";
import { createPlaywrightDriver } from "@hypercrawl/browser";
import { structureFingerprint } from "@hypercrawl/core";
import { InMemoryScriptCatalog, buildScript, libraryEntry } from "@hypercrawl/scripts";
import { launchTestChromium } from "../../scripts/src/chromium-test-helpers.js";
import { startSite, type RunningSite } from "../../scripts/src/__fixtures__/sites/server.js";
import { XSite } from "../../scripts/src/__fixtures__/sites/x-site.js";
import { createServer, type ServerDeps } from "./index.js";
import { BrowserSessionStore } from "./browser-sessions.js";
import { linkedInActEnabled } from "./script-tools.js";
import { routeToolCall, toolScope } from "./toolsets.js";

let browser: Browser | null = null;
let running: RunningSite<XSite>;
let store: BrowserSessionStore;
let sessionId = "";

const PRIVATE = process.env.HYPERCRAWL_ALLOW_PRIVATE_NETWORK;
beforeAll(async () => {
  // The fixture is on loopback: the egress check only admits it with the local-development flag.
  process.env.HYPERCRAWL_ALLOW_PRIVATE_NETWORK = "1";
  running = await startSite(new XSite());
  browser = (await launchTestChromium()).browser;
  store = new BrowserSessionStore({
    open: async () => {
      const page = await browser!.newPage();
      return { drivable: { close: () => page.close() } as never, driver: createPlaywrightDriver(page) };
    },
  });
  if (browser) sessionId = await store.open({} as never, "t");
}, 60000);

afterAll(async () => {
  if (PRIVATE === undefined) delete process.env.HYPERCRAWL_ALLOW_PRIVATE_NETWORK;
  else process.env.HYPERCRAWL_ALLOW_PRIVATE_NETWORK = PRIVATE;
  await browser?.close();
  await running.close();
});

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
  delete process.env.HYPERCRAWL_LINKEDIN_ACT;
});

async function connect(extra: Partial<ServerDeps> = {}) {
  const deps = {
    version: "test", tenantId: "t", fetchHtml: async () => "<html></html>",
    registry: { listAll: async () => [], findByDomain: async () => [] } as never,
    browserSessions: store, toolsets: "", ...extra,
  } as ServerDeps;
  const server = createServer(deps);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "script-act-test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  closers.push(() => Promise.all([client.close(), server.close()]));
  return client;
}

const textOf = (r: unknown) => ((r as { content: Array<{ text?: string }> }).content[0]?.text ?? "");
const payload = (r: unknown) => JSON.parse(textOf(r)) as Record<string, unknown>;
const act = (client: Client, args: Record<string, unknown>) => client.callTool({ name: "hypercrawl_act", arguments: { action: "script", sessionId, ...args } });
const posts = (text: string) => running.site.receipts.filter((r) => r.text === text).length;

describe("act action=script routing", () => {
  it("routes to the script runner with the run scope", () => {
    const r = routeToolCall("hypercrawl_act", { action: "script", sessionId: "s", scriptId: "x.post" });
    expect(r && "tool" in r ? r.tool : r).toBe("hypercrawl_script_run");
    expect(toolScope("hypercrawl_act", { action: "script" })).toBe("run");
  });

  it("HYPERCRAWL_LINKEDIN_ACT is off unless explicitly 1/true", () => {
    expect(linkedInActEnabled({})).toBe(false);
    expect(linkedInActEnabled({ HYPERCRAWL_LINKEDIN_ACT: "0" })).toBe(false);
    expect(linkedInActEnabled({ HYPERCRAWL_LINKEDIN_ACT: "1" })).toBe(true);
    expect(linkedInActEnabled({ HYPERCRAWL_LINKEDIN_ACT: "true" })).toBe(true);
  });
});

describe("act action=script over a real browser session", () => {
  const catalog = new InMemoryScriptCatalog();

  it("an unauthored script is refused with how to author it", async (ctx) => {
    if (!browser) ctx.skip();
    const client = await connect({ scriptCatalog: catalog });
    const r = await act(client, { scriptId: "x.post", inputs: { text: "never" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/author/);
  });

  it("author:true fingerprints the pages (navigation only) and stores the script", async (ctx) => {
    if (!browser) ctx.skip();
    const client = await connect({ scriptCatalog: catalog });
    const r = await act(client, { scriptId: "x.post", author: true, url: running.base });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(payload(r)).toMatchObject({ authored: "x.post", host: "127.0.0.1", pages: ["home"] });
    expect(await catalog.ids()).toEqual(["x.post"]);
    expect(running.site.receipts).toEqual([]);
  });

  it("without confirm it is a dry run: nothing is posted", async (ctx) => {
    if (!browser) ctx.skip();
    const client = await connect({ scriptCatalog: catalog });
    const r = await act(client, { scriptId: "x.post", inputs: { text: "verb post one" }, idempotencyKey: "k-a" });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(payload(r)).toMatchObject({ status: "dry_run", stoppedBefore: "post" });
    expect(posts("verb post one")).toBe(0);
  });

  it("confirm:true needs an idempotencyKey", async (ctx) => {
    if (!browser) ctx.skip();
    const client = await connect({ scriptCatalog: catalog });
    const r = await act(client, { scriptId: "x.post", inputs: { text: "verb post one" }, confirm: true });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/idempotencyKey/);
    expect(posts("verb post one")).toBe(0);
  });

  it("called directly (toolsets=all), hypercrawl_script_run also refuses confirm:true without an idempotencyKey", async (ctx) => {
    if (!browser) ctx.skip();
    const client = await connect({ scriptCatalog: catalog, toolsets: "all" });
    const r = await client.callTool({ name: "hypercrawl_script_run", arguments: { sessionId, scriptId: "x.post", inputs: { text: "direct no key" }, confirm: true } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/idempotencyKey/);
    expect(posts("direct no key")).toBe(0);
  });

  it("confirm:true posts once with a verified permalink; the same key replays the result", async (ctx) => {
    if (!browser) ctx.skip();
    const client = await connect({ scriptCatalog: catalog });
    const args = { scriptId: "x.post", inputs: { text: "verb post one" }, confirm: true, idempotencyKey: "k-a" };
    const first = await act(client, args);
    expect(first.isError, textOf(first)).toBeFalsy();
    const p = payload(first);
    expect(p).toMatchObject({ status: "succeeded", verified: true });
    const id = running.site.receipts.find((x) => x.text === "verb post one")!.id;
    expect(p.resultUrl).toBe(`${running.base}/me/status/${id}`);
    const again = await act(client, args);
    expect(textOf(again)).toBe(textOf(first));
    expect(posts("verb post one")).toBe(1);
    const reused = await act(client, { ...args, inputs: { text: "something else" } });
    expect(reused.isError).toBe(true);
    expect(posts("something else")).toBe(0);
  });

  it("a second, different post right after the first is refused by the action policy (minimum gap)", async (ctx) => {
    if (!browser) ctx.skip();
    const client = await connect({ scriptCatalog: catalog });
    const r = await act(client, { scriptId: "x.post", inputs: { text: "too soon" }, confirm: true, idempotencyKey: "k-soon" });
    expect(r.isError).toBe(true);
    expect(payload(r)).toMatchObject({ status: "failed", failure: { kind: "policy_blocked" } });
    expect(textOf(r)).toMatch(/HYPERCRAWL_SCRIPT_MIN_GAP_S/);
    expect(posts("too soon")).toBe(0);
  });

  it("a new key with the same inputs is still a duplicate (runtime idempotency; without a database the receipts live in this process)", async (ctx) => {
    if (!browser) ctx.skip();
    const client = await connect({ scriptCatalog: catalog });
    const r = await act(client, { scriptId: "x.post", inputs: { text: "verb post one" }, confirm: true, idempotencyKey: "k-b" });
    // The result says where the receipts are kept, so nobody reads process memory as a durable guarantee.
    expect(payload(r)).toMatchObject({ status: "duplicate", receipts: "process_memory" });
    expect(posts("verb post one")).toBe(1);
  });

  it("a script whose host is a private address is refused without the local-development flag", async (ctx) => {
    if (!browser) ctx.skip();
    const client = await connect({ scriptCatalog: catalog });
    process.env.HYPERCRAWL_ALLOW_PRIVATE_NETWORK = "0";
    try {
      const r = await act(client, { scriptId: "x.post", inputs: { text: "private host" } });
      expect(r.isError).toBe(true);
      const a = await act(client, { scriptId: "x.post", author: true, url: running.base });
      expect(a.isError).toBe(true);
    } finally {
      process.env.HYPERCRAWL_ALLOW_PRIVATE_NETWORK = "1";
    }
    expect(posts("private host")).toBe(0);
  });

  it("an unknown session fails loudly", async () => {
    const client = await connect({ scriptCatalog: catalog });
    const r = await client.callTool({ name: "hypercrawl_act", arguments: { action: "script", sessionId: "nope", scriptId: "x.post", inputs: { text: "x" } } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/no open browser session/);
  });
});

describe("authored scripts are per tenant", () => {
  it("a script one tenant authored (choosing its host) is not runnable by another tenant", async (ctx) => {
    if (!browser) ctx.skip();
    const other = await store.open({} as never, "u");
    const mine = await connect();
    const a = await act(mine, { scriptId: "x.reply", author: true, url: running.base, inputs: { statusUrl: `${running.base}/someone/status/500` } });
    expect(a.isError, textOf(a)).toBeFalsy();
    const theirs = await connect({ tenantId: "u" });
    const r = await theirs.callTool({ name: "hypercrawl_act", arguments: { action: "script", sessionId: other, scriptId: "x.reply", inputs: { statusUrl: `${running.base}/someone/status/500`, text: "cross tenant" } } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/not authored/);
    await store.close(other, "u");
  });
});

describe("LinkedIn acting stays off by default", () => {
  const entry = libraryEntry("linkedin.post")!;
  const live = buildScript(entry, {
    base: entry.live!.base, host: entry.live!.host,
    fingerprints: { feed: structureFingerprint("<html><body><main><p>x</p></main></body></html>") },
  });

  it("refuses a script on a live LinkedIn host before touching the browser", async (ctx) => {
    if (!browser) ctx.skip();
    const before = store.get(sessionId, "t")!.driver.currentUrl();
    const client = await connect({ scriptCatalog: new InMemoryScriptCatalog([live]) });
    for (const extra of [{}, { confirm: true, idempotencyKey: "li-1" }]) {
      const r = await act(client, { scriptId: "linkedin.post", inputs: { text: "hello" }, ...extra });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/HYPERCRAWL_LINKEDIN_ACT/);
    }
    expect(store.get(sessionId, "t")!.driver.currentUrl()).toBe(before);
  });

  it("refuses to author against LinkedIn too (no live navigation)", async (ctx) => {
    if (!browser) ctx.skip();
    const before = store.get(sessionId, "t")!.driver.currentUrl();
    const client = await connect({ scriptCatalog: new InMemoryScriptCatalog() });
    for (const extra of [{}, { url: "https://www.linkedin.com/" }]) {
      const r = await act(client, { scriptId: "linkedin.post", author: true, ...extra });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/HYPERCRAWL_LINKEDIN_ACT/);
    }
    // A page URL carried in the inputs cannot take the session to LinkedIn (or anywhere off the base) either.
    for (const statusUrl of ["https://www.linkedin.com/posts/status/123", "https://www.linkedin.com/feed/"]) {
      const r = await act(client, { scriptId: "x.reply", author: true, url: "https://x.com", inputs: { statusUrl } });
      expect(r.isError).toBe(true);
    }
    const off = await act(client, { scriptId: "x.reply", author: true, url: running.base, inputs: { statusUrl: running.base.replace("127.0.0.1", "localhost") + "/someone/status/500" } });
    expect(off.isError).toBe(true);
    expect(textOf(off)).toMatch(/outside/);
    const x = await act(client, { scriptId: "x.post", author: true, url: "https://www.linkedin.com/" });
    expect(x.isError).toBe(true);
    expect(store.get(sessionId, "t")!.driver.currentUrl()).toBe(before);
  });

  it("even with HYPERCRAWL_LINKEDIN_ACT=1, a LinkedIn script needs the LinkedIn profile session (run and author)", async (ctx) => {
    if (!browser) ctx.skip();
    process.env.HYPERCRAWL_LINKEDIN_ACT = "1";
    const before = store.get(sessionId, "t")!.driver.currentUrl();
    expect(store.get(sessionId, "t")!.linkedInProfile).toBeFalsy();
    const client = await connect({ scriptCatalog: new InMemoryScriptCatalog([live]) });
    for (const extra of [{}, { confirm: true, idempotencyKey: "li-2" }]) {
      const r = await act(client, { scriptId: "linkedin.post", inputs: { text: "hello" }, ...extra });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/signed-in browser profile/);
    }
    const a = await act(client, { scriptId: "linkedin.post", author: true });
    expect(a.isError).toBe(true);
    expect(textOf(a)).toMatch(/signed-in browser profile/);
    expect(store.get(sessionId, "t")!.driver.currentUrl()).toBe(before);
  });
});
