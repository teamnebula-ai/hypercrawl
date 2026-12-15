/**
 * One generate path (Phase 7 P7.1 dedupe): hypercrawl_generate and
 * hypercrawl_generate_public run the same runTemplateGeneration; `public` only
 * swaps the fetch (bounded anonymous GET + page checks + extract-only template
 * checks) for the session-aware fetchHtml.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Template } from "@hypercrawl/shared";
import { createServer, type ServerDeps } from "./index.js";
import { runTemplateGeneration } from "./public-generate.js";

function templateFor(url: string): Template {
  const target = new URL(url);
  const domain = target.hostname;
  const url_pattern = `${domain}${target.pathname}`;
  const now = "2026-10-13T00:00:00.000Z";
  return { domain, url_pattern, template_version: "1.0.0", version: 1, hit_count: 0, created_at: now, updated_at: now,
    tools: [{ name: "extract_title", description: "Read a title", inputSchema: {},
      _ghost_meta: { domain, url_pattern, version: 1, generated_at: now, type: "extract",
        selectors: { title: { primary: { method: "by_context", selector: "h1", confidence: 1 }, fallbacks: [] } } },
    }],
  };
}

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

function setup() {
  const fetchHtml = vi.fn(async () => "<html><h1>T</h1></html>");
  const generate = vi.fn(async ({ url }: { url: string }) => templateFor(url));
  const upsert = vi.fn(async () => {});
  return { fetchHtml, generate, upsert, deps: { tenantId: "t", fetchHtml, generate, registry: { upsert } } };
}

describe("runTemplateGeneration", () => {
  it("default: fetches through fetchHtml, generates and stores", async () => {
    const { deps, fetchHtml, generate, upsert } = setup();
    const t = await runTemplateGeneration({ url: "https://e.test/a" }, deps);
    expect(t.domain).toBe("e.test");
    expect(fetchHtml).toHaveBeenCalledWith("https://e.test/a");
    expect(generate).toHaveBeenCalledTimes(1);
    expect(upsert).toHaveBeenCalledWith("t", t);
  });

  it("public: never touches fetchHtml and refuses private destinations before the model", async () => {
    const { deps, fetchHtml, generate, upsert } = setup();
    await expect(runTemplateGeneration({ url: "https://127.0.0.1/", public: true }, deps)).rejects.toThrow();
    expect(fetchHtml).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });
});

describe("hypercrawl_generate public flag", () => {
  async function connect(extra: Partial<ServerDeps>) {
    const server = createServer({
      version: "test", tenantId: "t", fetchHtml: async () => "<html></html>",
      registry: { listAll: async () => [], findByDomain: async () => [], upsert: async () => {} } as never,
      toolsets: "legacy", ...extra,
    } as ServerDeps);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "generate-path", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    closers.push(() => Promise.all([client.close(), server.close()]));
    return client;
  }
  const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]!.text;

  it("is hypercrawl_generate_public (same result, same refusal)", async () => {
    const generate = vi.fn(async ({ url }: { url: string }) => templateFor(url));
    const client = await connect({ generate });
    const viaFlag = await client.callTool({ name: "hypercrawl_generate", arguments: { url: "https://e.test:8443/", public: true } });
    const viaAlias = await client.callTool({ name: "hypercrawl_generate_public", arguments: { url: "https://e.test:8443/" } });
    expect(viaFlag.isError).toBe(true);
    expect(text(viaFlag)).toBe(text(viaAlias));
    expect(generate).not.toHaveBeenCalled();
  });

  it("keeps the authenticated path's result text", async () => {
    const generate = vi.fn(async ({ url }: { url: string }) => templateFor(url));
    const client = await connect({ generate });
    const r = await client.callTool({ name: "hypercrawl_generate", arguments: { url: "https://e.test/a" } });
    expect(text(r)).toBe("Generated 1 tools for e.test: extract_title.");
  });

  it("keeps the not-configured message", async () => {
    const client = await connect({});
    const r = await client.callTool({ name: "hypercrawl_generate", arguments: { url: "https://e.test/a" } });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/Tool generation is not configured/);
  });
});

describe("hypercrawl_crawl public flag", () => {
  it("is hypercrawl_crawl_public (bounded anonymous GET; no browser fetch)", async () => {
    const fetchHtml = vi.fn(async () => "<html><body>rendered</body></html>");
    const server = createServer({
      version: "test", tenantId: "t", fetchHtml, fetchPlain: vi.fn(async () => { throw new Error("no plain fetch"); }),
      registry: { listAll: async () => [], findByDomain: async () => [] } as never, toolsets: "legacy",
    } as unknown as ServerDeps);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "crawl-path", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    closers.push(() => Promise.all([client.close(), server.close()]));
    const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]!.text;
    const viaFlag = await client.callTool({ name: "hypercrawl_crawl", arguments: { url: "https://e.test:8443/", public: true } });
    const viaAlias = await client.callTool({ name: "hypercrawl_crawl_public", arguments: { url: "https://e.test:8443/" } });
    expect(viaFlag.isError).toBe(true);
    expect(text(viaFlag)).toBe(text(viaAlias));
    expect(fetchHtml).not.toHaveBeenCalled();
  });
});
