import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./index.js";
import { buildServerDeps } from "./deps.js";

const PARA = "The committee met on Tuesday to review the proposal and agreed to publish the revised plan for public comment next month. ";
const ARTICLE =
  `<!doctype html><html><head><title>Plan</title></head><body><main><article><h1>Plan published</h1>` +
  Array.from({ length: 6 }, (_, i) => `<p>${PARA}Item ${i}.</p>`).join("") +
  `</article></main></body></html>`;
const SHELL = `<!doctype html><html><head><title>App</title><meta property="og:title" content="App"></head><body><div id="root"></div><script src="/a.js"></script></body></html>`;
const RENDERED = `<html><body><main><h1>Rendered page</h1><p>${PARA.repeat(4)}</p></main></body></html>`;

type Plain = (url: string) => Promise<{ html: string; status: number; contentType?: string; url?: string }>;
const ok = (html: string): Plain => async () => ({ html, status: 200, contentType: "text/html" });

async function connect(fetchPlain: Plain | undefined, extra: Record<string, unknown> = {}) {
  const fetchHtml = vi.fn(async (_url: string, _opts?: unknown) => RENDERED);
  const server = createServer({
    version: "test",
    tenantId: "t",
    registry: { recordRequest: async () => undefined } as never,
    fetchHtml,
    ...(fetchPlain ? { fetchPlain } : {}),
    ...extra,
  } as never);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const crawl = (args: Record<string, unknown>) => client.callTool({ name: "hypercrawl_crawl", arguments: { url: "https://example.com/p", ...args } });
  return { client, server, fetchHtml, crawl, close: () => Promise.all([client.close(), server.close()]) };
}
const text = (r: unknown): string => ((r as { content: unknown }).content as Array<{ type: string; text?: string }>)[0]!.text ?? "";

afterEach(() => vi.unstubAllEnvs());

describe("hypercrawl_crawl fetch first", () => {
  it("serves an accepted page from the plain fetch without rendering", async () => {
    const t = await connect(ok(ARTICLE));
    const r = await t.crawl({});
    expect(t.fetchHtml).not.toHaveBeenCalled();
    expect(r.isError).not.toBe(true);
    expect(text(r)).toContain("# Plan published");
    expect(r._meta).toMatchObject({ via: "fetch" });
    await t.close();
  });

  it("renders, unchanged, when the fetched page is an app shell, and says why", async () => {
    const t = await connect(ok(SHELL));
    const r = await t.crawl({});
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    expect(text(r)).toContain("# Rendered page");
    expect(r._meta).toMatchObject({ via: "render", fetchFirst: "app-shell" });
    await t.close();
  });

  it("renders when the plain fetch fails", async () => {
    const t = await connect(async () => {
      throw new Error("connect ECONNRESET");
    });
    const r = await t.crawl({});
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    expect(r._meta).toMatchObject({ via: "render", fetchFirst: "fetch-error" });
    await t.close();
  });

  it("renders when the fetched body is a soft 404", async () => {
    const soft = ARTICLE.replace("<title>Plan</title>", "<title>404: Page Not Found | Acme</title>");
    const t = await connect(ok(soft));
    const r = await t.crawl({});
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    expect(r._meta).toMatchObject({ via: "render", fetchFirst: "soft-404" });
    await t.close();
  });

  it("renders when the fetched body carries an explicit challenge marker the page class misses", async () => {
    const t = await connect(ok(ARTICLE.replace("<main>", `<main><div class="cf-chl-widget"></div>`)));
    const r = await t.crawl({});
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    expect(r._meta).toMatchObject({ via: "render" });
    await t.close();
  });

  it("classifies the fetched page as plain HTML: a sign-in wall is refused and rendered, not served", async () => {
    const login = `<!doctype html><html><head><title>Sign in</title></head><body><h1>Sign in to continue</h1><form><input type="email"><input type="password"></form></body></html>`;
    const t = await connect(ok(login));
    const r = await t.crawl({});
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    expect(r._meta).toMatchObject({ via: "render", fetchFirst: "auth-wall" });
    await t.close();
  });

  it("does not fetch when the call opts out with fetchFirst: false", async () => {
    const plain = vi.fn(ok(ARTICLE));
    const t = await connect(plain);
    const r = await t.crawl({ fetchFirst: false });
    expect(plain).not.toHaveBeenCalled();
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    expect(r._meta).toMatchObject({ via: "render", fetchFirst: "disabled" });
    await t.close();
  });

  it("does not fetch when HYPERCRAWL_FETCH_FIRST=0", async () => {
    vi.stubEnv("HYPERCRAWL_FETCH_FIRST", "0");
    const plain = vi.fn(ok(ARTICLE));
    const t = await connect(plain);
    await t.crawl({});
    expect(plain).not.toHaveBeenCalled();
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    await t.close();
  });

  it.each([
    ["actions", { actions: [{ type: "waitForTimeout", ms: 1 }] }],
    ["waitUntil", { waitUntil: "networkidle" }],
    ["format html", { format: "html" }],
    ["includeData", { includeData: true }],
    ["backend", { backend: "puppeteer" }],
    ["headless", { headless: false }],
  ])("always renders when the call asks for %s", async (_name, args) => {
    const plain = vi.fn(ok(ARTICLE));
    const t = await connect(plain);
    await t.crawl(args);
    expect(plain).not.toHaveBeenCalled();
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    await t.close();
  });

  it("keeps platform hosts and LinkedIn on their own routes", async () => {
    const plain = vi.fn(ok(ARTICLE));
    const t = await connect(plain);
    await t.crawl({ url: "https://x.com/someone" });
    await t.crawl({ url: "https://www.instagram.com/someone/" });
    expect(plain).not.toHaveBeenCalled();
    await t.close();
  });

  it("renders when the tenant has a stored login for the host", async () => {
    const plain = vi.fn(ok(ARTICLE));
    const t = await connect(plain, { resolveStorageState: async () => ({ cookies: [{ name: "s" }], origins: [] }) });
    await t.crawl({});
    expect(plain).not.toHaveBeenCalled();
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    await t.close();
  });

  it("without a plain fetcher (injected fetchHtml, tests) behaves exactly as before", async () => {
    const t = await connect(undefined);
    const r = await t.crawl({});
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    expect(text(r)).toContain("# Rendered page");
    await t.close();
  });

  it("lists fetchFirst in the tool schema", async () => {
    const t = await connect(ok(ARTICLE));
    const crawl = (await t.client.listTools()).tools.find((x) => x.name === "hypercrawl_crawl")!;
    expect(crawl.inputSchema.properties).toHaveProperty("fetchFirst");
    await t.close();
  });
});

describe("buildServerDeps fetchPlain", () => {
  const base = { HYPERCRAWL_CRAWL_DELAY_MS: "0" };
  const build = (env: Record<string, string>, opts: Record<string, unknown> = {}) =>
    buildServerDeps({ ...base, ...env }, { version: "test", robotsFetch: async () => null, ...opts });

  it("is wired by default", () => {
    expect(build({}).fetchPlain).toBeTypeOf("function");
  });
  it("is absent when disabled, when a proxy is configured, or when the whole fetch pipeline is injected", () => {
    expect(build({ HYPERCRAWL_FETCH_FIRST: "0" }).fetchPlain).toBeUndefined();
    expect(build({ HYPERCRAWL_PROXY: "http://u:p@proxy.example:1" }).fetchPlain).toBeUndefined();
    expect(build({}, { fetchHtml: async () => "" }).fetchPlain).toBeUndefined();
  });
});
