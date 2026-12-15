import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./index.js";

const FILL =
  "<p>The widget ships in two weeks and carries a one year warranty. Returns are accepted within thirty days of delivery for any reason at all.</p>";
const LD = `<script type="application/ld+json">{"@type":"Product","name":"Acme Widget Pro","sku":"AW-1","offers":{"price":49}}</script>`;
const PRODUCT = `<!doctype html><html><head><title>Store</title>${LD}</head><body><main><h1>Gear</h1>${FILL}${FILL}${FILL}</main></body></html>`;
const TEXT_ONLY = `<!doctype html><html><head><title>Store</title></head><body><main><h1>Gear</h1>${FILL}<p>The Acme Widget Pro costs $49.</p>${FILL}${FILL}</main></body></html>`;
const SHELL = `<!doctype html><html><head><title>App</title></head><body><div id="root"></div><script src="/a.js"></script></body></html>`;
const RENDERED = `<html><head>${LD}</head><body><main><h1>Rendered</h1>${FILL}</main></body></html>`;

type Plain = (url: string) => Promise<{ html: string; status: number; contentType?: string; url?: string }>;
const ok = (html: string): Plain => async () => ({ html, status: 200, contentType: "text/html" });

async function connect(fetchPlain: Plain | undefined, extra: Record<string, unknown> = {}) {
  const fetchHtml = vi.fn(async (_url: string, _opts?: unknown) => RENDERED);
  const server = createServer({
    version: "test",
    tenantId: "t",
    registry: {
      recordRequest: async () => undefined,
      findApiTemplate: async () => null,
      findByDomain: async () => [],
      upsertApiTemplate: async () => undefined,
    } as never,
    fetchHtml,
    emitAcquireMetric: () => {},
    ...(fetchPlain ? { fetchPlain } : {}),
    ...extra,
  } as never);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const acquire = async (args: Record<string, unknown> = {}) => {
    const r = await client.callTool({
      name: "hypercrawl_acquire",
      arguments: { url: "https://shop.example.com/p/1", needle: "Acme Widget Pro", maxUsd: 0.01, ...args },
    });
    return JSON.parse((r.content as Array<{ text: string }>)[0]!.text) as Record<string, any>;
  };
  return { fetchHtml, acquire, close: () => Promise.all([client.close(), server.close()]) };
}

beforeEach(() => vi.stubEnv("DATABASE_URL", ""));
afterEach(() => vi.unstubAllEnvs());

describe("hypercrawl_acquire fetch first", () => {
  it("answers from the plain-fetched page (structured data) without rendering, and says so", async () => {
    const t = await connect(ok(PRODUCT));
    const out = await t.acquire();
    expect(t.fetchHtml).not.toHaveBeenCalled();
    expect(out.blocked).toBe(false);
    expect(out.via).toBe("hydration");
    expect(out.served).toBe("fetch");
    await t.close();
  });

  it("answers a verified-text win from the fetched page without rendering, with lower confidence", async () => {
    const t = await connect(ok(TEXT_ONLY));
    const out = await t.acquire();
    expect(t.fetchHtml).not.toHaveBeenCalled();
    expect(out.via).toBe("text-verified");
    expect(out.confidence).toBeLessThan(1);
    expect(out.served).toBe("fetch");
    await t.close();
  });

  it("renders when the fetched page is an app shell (not acceptable), and says so", async () => {
    const t = await connect(ok(SHELL));
    const out = await t.acquire();
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    expect(out.served).toBe("render");
    await t.close();
  });

  it("renders when no cheap rung hits the acceptable fetched page", async () => {
    const t = await connect(ok(TEXT_ONLY.replace("Acme Widget Pro", "Other thing")));
    const out = await t.acquire();
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    expect(out.served).toBe("render");
    await t.close();
  });

  it("renders when the plain fetch fails", async () => {
    const t = await connect(async () => { throw new Error("ECONNRESET"); });
    const out = await t.acquire();
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    expect(out.served).toBe("render");
    await t.close();
  });

  it("fetchFirst: false on the call always renders", async () => {
    const fetchPlain = vi.fn(ok(PRODUCT));
    const t = await connect(fetchPlain);
    const out = await t.acquire({ fetchFirst: false });
    expect(fetchPlain).not.toHaveBeenCalled();
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    expect(out.served).toBe("render");
    await t.close();
  });

  it("HYPERCRAWL_FETCH_FIRST=0 always renders", async () => {
    vi.stubEnv("HYPERCRAWL_FETCH_FIRST", "0");
    const fetchPlain = vi.fn(ok(PRODUCT));
    const t = await connect(fetchPlain);
    await t.acquire();
    expect(fetchPlain).not.toHaveBeenCalled();
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    await t.close();
  });

  it("a caller-chosen backend or headless mode keeps the render path", async () => {
    const fetchPlain = vi.fn(ok(PRODUCT));
    const t = await connect(fetchPlain);
    await t.acquire({ backend: "puppeteer" });
    expect(fetchPlain).not.toHaveBeenCalled();
    await t.close();
  });

  it("a stored login for the host keeps the render path", async () => {
    const fetchPlain = vi.fn(ok(PRODUCT));
    const t = await connect(fetchPlain, { resolveStorageState: async () => ({ cookies: [], origins: [] }) });
    await t.acquire();
    expect(fetchPlain).not.toHaveBeenCalled();
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    await t.close();
  });

  it("without a plain fetch wired (proxy configured, pipeline injected) behaves as before", async () => {
    const t = await connect(undefined);
    const out = await t.acquire();
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    expect(out.served).toBe("render");
    await t.close();
  });

  it("applies the crawl's body veto (challenge markers) to the fetched page", async () => {
    const challenged = PRODUCT.replace("<main>", "<main><div>Checking your browser before accessing. Just a moment... cf-browser-verification</div>");
    const t = await connect(ok(challenged));
    const out = await t.acquire();
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    expect(out.served).toBe("render");
    await t.close();
  });
});
