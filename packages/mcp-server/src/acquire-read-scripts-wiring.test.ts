/**
 * hypercrawl_acquire with read scripts, through the real server wiring
 * (buildAcquireRunner): a page whose plain HTML carries its record but is
 * classified an app shell renders on visit 1; the recipe learned there (validated
 * on the plain HTML) answers its siblings from the plain fetch with no render.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./index.js";

interface P { name: string; sku: string; slug: string }
const ld = (p: P, host: string) =>
  `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "Product", name: p.name, sku: p.sku, url: `https://${host}/products/${p.slug}`, offers: { "@type": "Offer", price: "49.00" } })}</script>`;
/** Plain HTML: a client-rendered shell that still embeds the product record. */
const shell = (p: P, host: string) =>
  `<!doctype html><html><head><title>${p.name}</title>${ld(p, host)}</head><body><div id="root"></div><noscript>Enable JavaScript</noscript><script src="/a.js"></script><script src="/b.js"></script><script src="/c.js"></script></body></html>`;
const rendered = (p: P, host: string) =>
  `<html><head><title>${p.name}</title>${ld(p, host)}</head><body><div id="root"><main><h1>${p.name}</h1><p>In stock.</p></main></div></body></html>`;

const A: P = { name: "Acme Widget Pro", sku: "AW-1", slug: "alpha" };
const B: P = { name: "Bolt Gadget Max", sku: "BG-2", slug: "beta" };

/** A sign-in wall that still embeds the product record. */
const authWall = (p: P, host: string) =>
  `<!doctype html><html><head><title>Sign in</title>${ld(p, host)}</head><body><div id="root"><h1>Sign in to continue</h1><form><input type="password" name="password"></form></div><noscript>Enable JavaScript</noscript><script src="/a.js"></script><script src="/b.js"></script><script src="/c.js"></script></body></html>`;
/** A soft-404 that still embeds a product record. */
const soft404 = (p: P, host: string) =>
  `<!doctype html><html><head><title>Page not found</title>${ld(p, host)}</head><body><div id="root"></div><noscript>Enable JavaScript</noscript><script src="/a.js"></script><script src="/b.js"></script><script src="/c.js"></script></body></html>`;

async function connect(host: string, plainBeta?: (p: P, host: string) => string | Error) {
  const byUrl = (u: string): P => (u.endsWith("/beta") ? B : A);
  const fetchHtml = vi.fn(async (u: string, _opts?: unknown) => rendered(byUrl(u), host));
  const fetchPlain = vi.fn(async (u: string) => {
    const body = plainBeta && u.endsWith("/beta") ? plainBeta(B, host) : shell(byUrl(u), host);
    if (body instanceof Error) throw body;
    return { html: body, status: 200, contentType: "text/html" };
  });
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
    fetchPlain,
    emitAcquireMetric: () => {},
  } as never);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const acquire = async (p: P, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({
      name: "hypercrawl_acquire",
      arguments: { url: `https://${host}/products/${p.slug}`, maxUsd: 0.01, ...args },
    });
    return JSON.parse((r.content as Array<{ text: string }>)[0]!.text) as Record<string, any>;
  };
  return { fetchHtml, fetchPlain, acquire, close: () => Promise.all([client.close(), server.close()]) };
}

beforeEach(() => vi.stubEnv("DATABASE_URL", ""));
afterEach(() => vi.unstubAllEnvs());

describe("hypercrawl_acquire read scripts (server wiring)", () => {
  it("visit 1 renders an app-shell page; the recipe it learns answers the sibling from the plain fetch, no render", async () => {
    const t = await connect("rs1.example.com");
    const first = await t.acquire(A, { needle: A.sku });
    expect(first.served).toBe("render");
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    const second = await t.acquire(B);
    expect(second.route).toBe("recipe");
    expect(second.served).toBe("fetch");
    expect(JSON.stringify(second.data)).toContain(B.sku);
    expect(t.fetchHtml).toHaveBeenCalledTimes(1);
    await t.close();
  });

  it("fetchFirst: false never runs a recipe", async () => {
    const t = await connect("rs2.example.com");
    await t.acquire(A, { needle: A.sku });
    const out = await t.acquire(B, { fetchFirst: false });
    expect(out.route).toBeUndefined();
    expect(t.fetchHtml).toHaveBeenCalledTimes(2);
    await t.close();
  });

  it("HYPERCRAWL_READ_SCRIPTS=0 learns and uses no recipe", async () => {
    vi.stubEnv("HYPERCRAWL_READ_SCRIPTS", "0");
    const t = await connect("rs3.example.com");
    await t.acquire(A, { needle: A.sku });
    const out = await t.acquire(B);
    expect(out.route).toBeUndefined();
    expect(t.fetchHtml).toHaveBeenCalledTimes(2);
    await t.close();
  });

  it("a sign-in wall sibling that embeds its record never gets a recipe answer (review: page-class veto)", async () => {
    const t = await connect("rs4.example.com", authWall);
    await t.acquire(A, { needle: A.sku });
    const out = await t.acquire(B);
    expect(out.route).toBeUndefined();
    await t.close();
  });

  it("a soft-404 sibling that embeds a record never gets a recipe answer (review: page-class veto)", async () => {
    const t = await connect("rs5.example.com", soft404);
    await t.acquire(A, { needle: A.sku });
    const out = await t.acquire(B);
    expect(out.route).toBeUndefined();
    await t.close();
  });

  it("a failing plain GET is tried once per acquisition and the page still renders (shared GET, review)", async () => {
    const t = await connect("rs6.example.com", () => new Error("ETIMEDOUT plain"));
    await t.acquire(A, { needle: A.sku });
    const before = t.fetchPlain.mock.calls.filter((c) => String(c[0]).endsWith("/beta")).length;
    const out = await t.acquire(B);
    expect(out.route).toBeUndefined();
    expect(out.served).toBe("render");
    expect(JSON.stringify(out.data)).toContain(B.sku);
    expect(t.fetchPlain.mock.calls.filter((c) => String(c[0]).endsWith("/beta")).length - before).toBe(1);
    await t.close();
  });
});
