/**
 * HYPERCRAWL_SNAPSHOT (experimental): hypercrawl_read format=snapshot and hypercrawl_act
 * action=observe / action=step.
 *
 *  - Flag off: every listed tool's name, description and input schema is byte-identical
 *    to the golden captured before the feature existed (verbs and all toolsets), and the
 *    new values are refused exactly as unknown values always were.
 *  - Flag on: the read returns a compact accessibility tree with @refs and a snapshotId,
 *    and refuses challenge / blocked pages like the markdown read; act observe/step run
 *    ref steps in an open session (loopback fixture, real Chromium when present).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { chromium, type Browser } from "playwright";
import { createPlaywrightDriverPage } from "@hypercrawl/browser";
import { createServer, type ServerDeps } from "./index.js";
import { BrowserSessionStore } from "./browser-sessions.js";
import { sessionDriver } from "./session-driver.js";
import { FACADES, TOOL_SCOPES, routeToolCall, toolScope } from "./toolsets.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDEN = join(HERE, "__fixtures__", "flag-off-tools.json");

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
  delete process.env.HYPERCRAWL_SNAPSHOT;
});

const noBrowser = new BrowserSessionStore({ open: async () => { throw new Error("no browser in tests"); }, maxSessions: 1 });

function baseDeps(extra: Partial<ServerDeps> = {}): ServerDeps {
  return {
    version: "test", tenantId: "t", fetchHtml: async () => "<html><body><h1>Hi</h1></body></html>",
    registry: { listAll: async () => [], findByDomain: async () => [] } as never,
    browserSessions: noBrowser,
    authList: async () => [], authDelete: async () => 1, accountList: async () => [], accountRemove: async () => 1,
    doctor: async () => [],
    ...extra,
  } as ServerDeps;
}

async function connect(toolsets: string, extra: Partial<ServerDeps> = {}) {
  const server = createServer({ ...baseDeps(extra), toolsets });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "snapshot-test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  closers.push(() => Promise.all([client.close(), server.close()]));
  return client;
}

const textOf = (r: unknown) => ((r as { content: Array<{ text?: string }> }).content[0]?.text ?? "");

async function surface(toolsets: string) {
  const client = await connect(toolsets);
  const tools = (await client.listTools()).tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  return tools.sort((x, y) => x.name.localeCompare(y.name));
}

describe("flag off: no change", () => {
  it("lists byte-identical tools, descriptions and schemas (verbs and all), unset or 0", async () => {
    const now = { verbs: await surface(""), all: await surface("all") };
    if (process.env.HC_WRITE_GOLDEN === "1") {
      mkdirSync(dirname(GOLDEN), { recursive: true });
      writeFileSync(GOLDEN, JSON.stringify(now, null, 1) + "\n");
    }
    expect(existsSync(GOLDEN)).toBe(true);
    const golden = readFileSync(GOLDEN, "utf8");
    expect(JSON.stringify(now, null, 1) + "\n").toBe(golden);
    process.env.HYPERCRAWL_SNAPSHOT = "0";
    expect(JSON.stringify({ verbs: await surface(""), all: await surface("all") }, null, 1) + "\n").toBe(golden);
  });

  it("refuses format=snapshot and the observe/step actions as unknown values", async () => {
    const client = await connect("");
    const read = await client.callTool({ name: "hypercrawl_read", arguments: { url: "https://e.test/", format: "snapshot" } });
    expect(read.isError).toBe(true);
    const act = await client.callTool({ name: "hypercrawl_act", arguments: { action: "observe", sessionId: "s" } });
    expect(act.isError).toBe(true);
    expect(textOf(act)).toMatch(/action/);
  });
});

/** A rendered page the injected snapshot fetcher returns: aria snapshot + its HTML. */
const ARTICLE_HTML = "<html><head><title>Article</title></head><body><main><h1>Field notes</h1><p>" +
  "The quick survey counted forty-two herons along the estuary this spring. ".repeat(6) + "</p><a href=\"/next\">Next</a></main></body></html>";
const ARTICLE_ARIA = [
  "- main [ref=e1]:",
  "  - heading \"Field notes\" [level=1] [ref=e2]",
  "  - paragraph [ref=e3]: The quick survey counted forty-two herons along the estuary this spring.",
  "  - link \"Next\" [ref=e4] [cursor=pointer]:",
  "    - /url: /next",
].join("\n");
const CHALLENGE_HTML = "<html><head><title>Just a moment...</title></head><body><h1>Just a moment...</h1>" +
  "<p>Checking your browser before accessing the site.</p><div id=\"challenge-form\"></div><div class=\"cf-browser-verification\"></div></body></html>";

describe("flag on: hypercrawl_read format=snapshot", () => {
  it("declares format=snapshot and maxLines on the read verb and routes it to the snapshot read", async () => {
    process.env.HYPERCRAWL_SNAPSHOT = "1";
    const client = await connect("");
    const read = (await client.listTools()).tools.find((t) => t.name === "hypercrawl_read")!;
    const props = read.inputSchema.properties as Record<string, { enum?: string[] }>;
    expect(props.format?.enum).toEqual(["markdown", "html", "snapshot"]);
    expect(props.maxLines).toBeDefined();
    const route = routeToolCall("hypercrawl_read", { url: "https://e.test/", format: "snapshot", maxLines: 50 });
    expect(route && "tool" in route ? [route.tool, route.args] : route).toEqual(["hypercrawl_crawl_snapshot", { url: "https://e.test/", maxLines: 50 }]);
    expect(TOOL_SCOPES.hypercrawl_crawl_snapshot).toBe("run");
    expect(toolScope("hypercrawl_read", { url: "https://e.test/", format: "snapshot" })).toBe("run");
  });

  it("returns the compact tree with @refs and a snapshotId", async () => {
    process.env.HYPERCRAWL_SNAPSHOT = "1";
    const fetchSnapshot = vi.fn(async (url: string) => ({ html: ARTICLE_HTML, finalUrl: url, aria: ARTICLE_ARIA, title: "Article" }));
    const client = await connect("", { fetchSnapshot });
    const r = await client.callTool({ name: "hypercrawl_read", arguments: { url: "https://e.test/a", format: "snapshot" } });
    expect(r.isError).toBeFalsy();
    const text = textOf(r);
    expect(text).toMatch(/^snapshotId: r[0-9a-f]{10} · https:\/\/e\.test\/a · 3 lines/);
    expect(text).toContain("# Field notes");
    expect(text).toContain("forty-two herons");
    expect(text).toContain('link "Next" @e4');
    expect((r as { _meta?: Record<string, unknown> })._meta).toMatchObject({ via: "render", lines: 3, truncated: false });
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
  });

  it("marks a challenge page blocked and returns no snapshot", async () => {
    process.env.HYPERCRAWL_SNAPSHOT = "1";
    const fetchSnapshot = async (url: string) => ({ html: CHALLENGE_HTML, finalUrl: url, aria: "- heading \"Just a moment...\" [level=1] [ref=e1]", title: "Just a moment..." });
    const client = await connect("", { fetchSnapshot });
    const r = await client.callTool({ name: "hypercrawl_read", arguments: { url: "https://e.test/c", format: "snapshot" } });
    expect(r.isError).toBe(true);
    const body = JSON.parse(textOf(r)) as Record<string, unknown>;
    expect(body).toMatchObject({ url: "https://e.test/c", blocked: true, code: "CHALLENGE" });
    expect(textOf(r)).not.toContain("snapshotId");
  });

  it("turns a fetch failure into the same structured envelope as the markdown read", async () => {
    process.env.HYPERCRAWL_SNAPSHOT = "1";
    const client = await connect("", { fetchSnapshot: async () => { throw new Error("net::ERR_NAME_NOT_RESOLVED at https://e.test/x"); } });
    const r = await client.callTool({ name: "hypercrawl_read", arguments: { url: "https://e.test/x", format: "snapshot" } });
    expect(r.isError).toBe(true);
    expect(JSON.parse(textOf(r))).toMatchObject({ blocked: true, url: "https://e.test/x" });
  });

  it("caps lines with maxLines", async () => {
    process.env.HYPERCRAWL_SNAPSHOT = "1";
    const client = await connect("", { fetchSnapshot: async (url: string) => ({ html: ARTICLE_HTML, finalUrl: url, aria: ARTICLE_ARIA, title: "Article" }) });
    const r = await client.callTool({ name: "hypercrawl_read", arguments: { url: "https://e.test/a", format: "snapshot", maxLines: 1 } });
    expect(textOf(r)).toContain("… 2 more lines (maxLines=1)");
  });
});

describe("flag on: act observe and step", () => {
  it("adds observe and step to the act verb with their keys, and declares every key the tools accept", async () => {
    process.env.HYPERCRAWL_SNAPSHOT = "1";
    const client = await connect("");
    const act = (await client.listTools()).tools.find((t) => t.name === "hypercrawl_act")!;
    const props = act.inputSchema.properties as Record<string, { enum?: string[] }>;
    expect(props.action?.enum).toEqual(expect.arrayContaining(["observe", "step"]));
    expect(props.op?.enum).toEqual(["click", "fill", "select", "press", "scroll", "wait", "navigate"]);
    for (const k of ["snapshotId", "name", "maxLines", "ms", "urlChange"]) expect(props[k], k).toBeDefined();

    const spy = vi.spyOn(McpServer.prototype, "registerTool");
    createServer({ ...baseDeps(), toolsets: "all" });
    const keys = new Map<string, string[]>();
    for (const [name, config] of spy.mock.calls as unknown as Array<[string, { inputSchema?: unknown }]>) {
      if (keys.has(name)) continue;
      const s = config.inputSchema as { shape?: Record<string, unknown> } | Record<string, unknown> | undefined;
      keys.set(name, Object.keys((s as { shape?: Record<string, unknown> })?.shape ?? s ?? {}));
    }
    spy.mockRestore();
    const facade = FACADES.find((f) => f.name === "hypercrawl_act")!;
    const declared = new Set([...Object.keys(facade.shape), ...Object.keys(facade.flagged?.()?.shape ?? {})]);
    for (const tool of ["hypercrawl_browser_observe", "hypercrawl_browser_step"]) {
      expect(keys.has(tool), tool).toBe(true);
      for (const k of keys.get(tool)!) expect(declared.has(k), `${tool}.${k}`).toBe(true);
      expect(TOOL_SCOPES[tool]).toBe("run");
    }
    const read = FACADES.find((f) => f.name === "hypercrawl_read")!;
    const readDeclared = new Set([...Object.keys(read.shape), ...Object.keys(read.flagged?.()?.shape ?? {})]);
    for (const k of keys.get("hypercrawl_crawl_snapshot") ?? ["missing"]) expect(readDeclared.has(k), `crawl_snapshot.${k}`).toBe(true);
  });

  it("an unknown session fails loudly", async () => {
    process.env.HYPERCRAWL_SNAPSHOT = "1";
    const client = await connect("");
    const r = await client.callTool({ name: "hypercrawl_act", arguments: { action: "observe", sessionId: "gone" } });
    expect(textOf(r)).toMatch(/no open browser session/);
  });
});

// ---- real Chromium on a loopback fixture ----

const PAGE = `<!doctype html><html><head><title>Compose</title></head><body><main><h1>Compose</h1>
<form action="/sent" method="post"><label>Message <input name="m"></label><button type="submit">Send</button></form>
<button type="button" onclick="document.getElementById('c').textContent='clicked'">Preview</button><p id="c">idle</p>
</main></body></html>`;
let sent = 0;
let http: Server;
let base = "";
let browser: Browser | null = null;
try {
  browser = await chromium.launch({ headless: true });
} catch {
  browser = null;
}
const real = browser ? it : it.skip;

beforeAll(async () => {
  http = createHttpServer((req, res) => {
    if (req.method === "POST" && req.url === "/sent") {
      sent += 1;
      res.writeHead(303, { location: "/done" });
      return res.end();
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url === "/done" ? "<html><head><title>Sent</title></head><body><h1>Sent</h1></body></html>" : PAGE);
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => http.close(() => r()));
});

describe("flag on: ref steps over MCP (real Chromium)", () => {
  real("observe, step, needs_confirmation, confirmed commit, stale_ref", async () => {
    process.env.HYPERCRAWL_SNAPSHOT = "1";
    const ctx = await browser!.newContext();
    closers.push(() => ctx.close());
    const store = new BrowserSessionStore({
      maxSessions: 1,
      open: async () => {
        const page = await ctx.newPage();
        await page.goto(`${base}/`);
        return { drivable: { page: page as never, close: () => page.close() }, driver: sessionDriver(createPlaywrightDriverPage(page)) };
      },
    });
    closers.push(() => store.dispose());
    const sessionId = await store.open({}, "t");
    const client = await connect("", { browserSessions: store });
    const call = async (args: Record<string, unknown>) => client.callTool({ name: "hypercrawl_act", arguments: args });

    const obs = await call({ action: "observe", sessionId });
    expect(obs.isError).toBeFalsy();
    const snapText = textOf(obs);
    const snapshotId = /^snapshotId: (s\w+)/.exec(snapText)?.[1];
    expect(snapshotId).toBeDefined();
    const ref = (role: string, name: string) => new RegExp(`${role} "${name}" (@e\\d+)`).exec(snapText)?.[1];

    const preview = await call({ action: "step", sessionId, snapshotId, op: "click", ref: ref("button", "Preview") });
    expect(preview.isError).toBeFalsy();
    const p = JSON.parse(textOf(preview)) as { ok: boolean; snapshotId: string; diff: { added: string[] } };
    expect(p.ok).toBe(true);
    expect(p.diff.added).toContain("clicked");

    const stale = await call({ action: "step", sessionId, snapshotId, op: "click", ref: ref("button", "Preview") });
    expect(stale.isError).toBe(true);
    expect(JSON.parse(textOf(stale))).toMatchObject({ ok: false, code: "stale_ref" });

    const fill = JSON.parse(textOf(await call({ action: "step", sessionId, snapshotId: p.snapshotId, op: "fill", ref: ref("textbox", "Message"), text: "hi" }))) as { snapshotId: string };
    const unconfirmed = await call({ action: "step", sessionId, snapshotId: fill.snapshotId, op: "click", ref: ref("button", "Send") });
    expect(unconfirmed.isError).toBe(true);
    expect(JSON.parse(textOf(unconfirmed))).toMatchObject({ code: "needs_confirmation", element: { role: "button", name: "Send" } });
    expect(sent).toBe(0);
    const confirmed = await call({ action: "step", sessionId, snapshotId: fill.snapshotId, op: "click", ref: ref("button", "Send"), confirm: true });
    expect(confirmed.isError).toBeFalsy();
    expect(JSON.parse(textOf(confirmed))).toMatchObject({ ok: true, committed: true, urlChanged: true, url: `${base}/done` });
    expect(sent).toBe(1);
  }, 60_000);
});
