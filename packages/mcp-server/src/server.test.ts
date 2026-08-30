import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import * as cheerio from "cheerio";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Registry } from "@hypercrawl/registry";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "@hypercrawl/registry/test-helpers";
import type { ApiMeta, Template } from "@hypercrawl/shared";
import { computeFingerprint, fingerprintString, ResponseCache } from "@hypercrawl/core";
import { createServer, buildApplyConfig, extractionUrlMismatch, platformUrlMismatch } from "./index.js";

const T = "local";
// The suite drives the server against a real registry (Postgres/testcontainers);
// skip cleanly where no container runtime is reachable. See hasContainerRuntime.
const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let reg: Registry;

if (RUN) {
  beforeAll(async () => {
    // One ephemeral Postgres for the whole suite; many tenants so row-count
    // assertions per test are unambiguous (the service Registry filters tenant_id).
    env = await startRegistryTestDb([
      "local",
      "t-generate",
      "t-data-replay",
      "t-data-learn",
      "t-data-nolearn",
    ]);
    reg = new Registry(env.db);
  }, 180_000);

  afterAll(async () => {
    await stopRegistryTestDb(env);
  });
}

/** Build a connected client with the shared Registry + a tenant default. */
async function connectedClient(
  deps: Omit<Parameters<typeof createServer>[0], "registry" | "tenantId"> & {
    registry?: Registry;
    tenantId?: string;
  },
) {
  const server = createServer({
    registry: reg,
    tenantId: T,
    ...deps,
    fetchDocument: deps.fetchDocument ?? (async (url, opts) => ({
      html: await deps.fetchHtml(url, opts),
      finalUrl: url,
    })),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function healingTemplate(): Template {
  const original = cheerio.load('<main><h3 class="title">Recovered Title</h3></main>');
  const fingerprint = fingerprintString(computeFingerprint(original, original("h3.title").get(0)!));
  const now = "2026-08-30T00:00:00.000Z";
  return {
    domain: "blog.test",
    url_pattern: "blog.test/post",
    template_version: "1.0.0",
    version: 1,
    hit_count: 0,
    created_at: now,
    updated_at: now,
    tools: [{
      name: "post",
      description: "post",
      inputSchema: {},
      _ghost_meta: {
        type: "extract",
        domain: "blog.test",
        url_pattern: "blog.test/post",
        version: 1,
        generated_at: now,
        selectors: {
          title: {
            primary: { method: "by_context", selector: "h3.title", confidence: 0.9, fingerprint },
            fallbacks: [],
          },
        },
      },
    }],
  };
}

describe("hypercrawl_extract recovery wiring", () => {
  it("persists a proven below-threshold heal when a generator is configured", async () => {
    const template = healingTemplate();
    const promoteHealedSelector = vi.fn(async () => true);
    const registry = {
      findByDomain: vi.fn(async () => [template]),
      promoteHealedSelector,
    } as unknown as Registry;
    const generate = vi.fn(async () => template);
    const client = await connectedClient({
      registry,
      tenantId: "tenant-heal",
      version: "1.0.0",
      fetchHtml: async () => '<main><h3 class="post-heading">Recovered Title</h3></main>',
      generate,
    });

    const response = await client.callTool({
      name: "hypercrawl_extract",
      arguments: { url: "https://blog.test/post", domain: "blog.test", tool: "post" },
    });
    const payload = JSON.parse((response.content as { type: string; text: string }[])[0]!.text);
    expect(payload.regeneration.reason).toBe("below-threshold");
    expect(generate).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(promoteHealedSelector).toHaveBeenCalledOnce());
  });

  it("persists a proven heal when queued regeneration fails", async () => {
    const template = healingTemplate();
    const selectors = template.tools[0]!._ghost_meta;
    if (!("selectors" in selectors)) throw new Error("expected selectors");
    selectors.selectors.price = {
      primary: { method: "by_context", selector: ".missing-price", confidence: 0.9 },
      fallbacks: [],
    };
    const promoteHealedSelector = vi.fn(async () => true);
    const registry = {
      findByDomain: vi.fn(async () => [template]),
      promoteHealedSelector,
      upsert: vi.fn(),
    } as unknown as Registry;
    const client = await connectedClient({
      registry,
      tenantId: "tenant-failed-regeneration",
      version: "1.0.0",
      fetchHtml: async () => '<main><h3 class="post-heading">Recovered Title</h3></main>',
      generate: async () => { throw new Error("generator unavailable"); },
    });

    const response = await client.callTool({
      name: "hypercrawl_extract",
      arguments: { url: "https://blog.test/post", domain: "blog.test", tool: "post" },
    });
    const payload = JSON.parse((response.content as { type: string; text: string }[])[0]!.text);
    expect(payload.regeneration.reason).toBe("queued");
    await vi.waitFor(() => expect(promoteHealedSelector).toHaveBeenCalledOnce());
  });

  it("queues recovery independently for sibling tools on the same URL pattern", async () => {
    const current = healingTemplate();
    const first = current.tools[0]!;
    const firstMeta = first._ghost_meta;
    if (!("selectors" in firstMeta)) throw new Error("expected selectors");
    firstMeta.selectors.title!.primary = {
      method: "by_context",
      selector: ".old-title",
      confidence: 0.9,
    };
    const second = structuredClone(first);
    second.name = "comments";
    const secondMeta = second._ghost_meta;
    if (!("selectors" in secondMeta)) throw new Error("expected selectors");
    secondMeta.selectors = {
      comments: {
        primary: { method: "by_context", selector: ".old-comments", confidence: 0.9 },
        fallbacks: [],
      },
    };
    current.tools.push(second);

    const candidate = structuredClone(current);
    const firstCandidateMeta = candidate.tools[0]!._ghost_meta;
    const secondCandidateMeta = candidate.tools[1]!._ghost_meta;
    if (!("selectors" in firstCandidateMeta) || !("selectors" in secondCandidateMeta)) {
      throw new Error("expected selectors");
    }
    firstCandidateMeta.selectors.title!.primary.selector = ".new-title";
    secondCandidateMeta.selectors.comments!.primary.selector = ".new-comments";

    const promoteRegeneratedTool = vi.fn(async (
      _tenantId: string,
      _domain: string,
      _urlPattern: string,
      _tool: Template["tools"][number],
    ) => true);
    const registry = {
      findByDomain: vi.fn(async () => [current]),
      promoteRegeneratedTool,
      promoteHealedSelector: vi.fn(async () => true),
    } as unknown as Registry;
    const generate = vi.fn(async () => candidate);
    const client = await connectedClient({
      registry,
      tenantId: "tenant-sibling-recovery",
      version: "1.0.0",
      fetchHtml: async () =>
        '<main><h3 class="new-title">Post</h3><div class="new-comments">Comments</div></main>',
      generate,
    });

    const responses = await Promise.all([
      client.callTool({
        name: "hypercrawl_extract",
        arguments: { url: "https://blog.test/post", domain: "blog.test", tool: "post" },
      }),
      client.callTool({
        name: "hypercrawl_extract",
        arguments: { url: "https://blog.test/post", domain: "blog.test", tool: "comments" },
      }),
    ]);
    const reasons = responses.map((response) => {
      const payload = JSON.parse((response.content as { type: string; text: string }[])[0]!.text);
      return payload.regeneration.reason;
    });

    expect(reasons).toEqual(["queued", "queued"]);
    await vi.waitFor(() => expect(promoteRegeneratedTool).toHaveBeenCalledTimes(2));
    expect(promoteRegeneratedTool.mock.calls.map((call) => call[3].name).sort())
      .toEqual(["comments", "post"]);
  });

  it("rejects extractor URLs outside the stored host and path before fetching", async () => {
    const current = healingTemplate();
    const fetchHtml = vi.fn(async () => "attacker html");
    const registry = {
      findByDomain: vi.fn(async () => [current]),
      promoteRegeneratedTool: vi.fn(async () => true),
      promoteHealedSelector: vi.fn(async () => true),
    } as unknown as Registry;
    const generate = vi.fn(async () => current);
    const client = await connectedClient({
      registry,
      tenantId: "tenant-url-binding",
      version: "1.0.0",
      fetchHtml,
      generate,
    });

    for (const url of ["https://attacker.test/post", "https://blog.test/unrelated"]) {
      const response = await client.callTool({
        name: "hypercrawl_extract",
        arguments: { url, domain: "blog.test", tool: "post" },
      });
      expect(response.isError).toBe(true);
      expect((response.content as { text: string }[])[0]!.text).toMatch(/does not match template/);
    }
    expect(fetchHtml).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it("rejects a browser redirect outside the stored extractor contract", async () => {
    const current = healingTemplate();
    const generate = vi.fn(async () => current);
    const client = await connectedClient({
      registry: {
        findByDomain: vi.fn(async () => [current]),
        promoteRegeneratedTool: vi.fn(async () => true),
        promoteHealedSelector: vi.fn(async () => true),
      } as unknown as Registry,
      tenantId: "tenant-final-url-binding",
      version: "1.0.0",
      fetchHtml: async () => "unused",
      fetchDocument: async () => ({
        html: '<main><h3 class="post-heading">Attacker</h3></main>',
        finalUrl: "https://attacker.test/post",
      }),
      generate,
    });

    const response = await client.callTool({
      name: "hypercrawl_extract",
      arguments: { url: "https://blog.test/post", domain: "blog.test", tool: "post" },
    });
    expect(response.isError).toBe(true);
    expect((response.content as { text: string }[])[0]!.text).toMatch(/does not match template/);
    expect(generate).not.toHaveBeenCalled();
  });
});

describe("extractionUrlMismatch", () => {
  it("matches exact and parameterized template paths", () => {
    expect(extractionUrlMismatch(
      "https://www.shop.test/p/42",
      "shop.test",
      "shop.test/p/{slug}",
    )).toBeNull();
    expect(extractionUrlMismatch(
      "https://shop.test/category/42",
      "shop.test",
      "shop.test/p/{slug}",
    )).toMatch(/path/);
  });
});

describe.skipIf(!RUN)("createServer", () => {
  it("exposes hypercrawl_status reporting the version", async () => {
    const client = await connectedClient({ fetchHtml: async () => "<html></html>", version: "9.9.9" });
    const res = await client.callTool({ name: "hypercrawl_status", arguments: {} });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    expect(text).toContain("9.9.9");
  });

  it("hypercrawl_crawl returns markdown for the fetched page", async () => {
    const client = await connectedClient({
      fetchHtml: async () => "<main><h1>Doc</h1><p>body</p></main>",
      version: "1.0.0",
    });
    const res = await client.callTool({ name: "hypercrawl_crawl", arguments: { url: "https://x.test" } });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    expect(text).toContain("# Doc");
  });

  it("hypercrawl_crawl with includeData returns embedded data + frameworks", async () => {
    const html =
      '<main><h1>Listing</h1></main><script id="__NEXT_DATA__" type="application/json">{"props":{"id":7}}</script>';
    const client = await connectedClient({ fetchHtml: async () => html, version: "1.0.0" });
    const res = await client.callTool({
      name: "hypercrawl_crawl",
      arguments: { url: "https://x.test", includeData: true },
    });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    const parsed = JSON.parse(text) as {
      markdown: string;
      embedded: { source: string; data: unknown }[];
      frameworks: string[];
    };
    expect(parsed.markdown).toContain("# Listing");
    const next = parsed.embedded.find((r) => r.source === "__NEXT_DATA__");
    expect(next?.data).toEqual({ props: { id: 7 } });
    expect(parsed.frameworks).toContain("nextjs");
  });

  it("lists the registered tools (incl. site traversal)", async () => {
    const client = await connectedClient({ fetchHtml: async () => "", version: "1.0.0" });
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "hypercrawl_status",
        "hypercrawl_crawl",
        "hypercrawl_tools",
        "hypercrawl_extract",
        "hypercrawl_generate",
        "hypercrawl_cookie_sync",
        "hypercrawl_map",
        "hypercrawl_crawl_site",
        "hypercrawl_search",
      ]),
    );
  });

  it("hypercrawl_generate runs the injected generator and persists tools to the registry", async () => {
    const tenant = "t-generate";
    const now = "2026-05-27T00:00:00.000Z";
    const fakeTemplate: Template = {
      domain: "www.reddit.com",
      url_pattern: "www.reddit.com/r/news/",
      template_version: "1.0.0",
      version: 1,
      hit_count: 0,
      created_at: now,
      updated_at: now,
      tools: [
        {
          name: "reddit_extract_posts",
          description: "Extract posts.",
          inputSchema: { type: "object", properties: {}, required: [] },
          _ghost_meta: {
            domain: "www.reddit.com",
            url_pattern: "www.reddit.com/r/news/",
            type: "extract",
            version: 1,
            generated_at: now,
            selectors: {
              title: { primary: { method: "by_context", selector: "h3", confidence: 0.9 }, fallbacks: [] },
            },
          },
        },
      ],
    };
    const client = await connectedClient({
      fetchHtml: async () => "<main><h3>Post</h3></main>",
      tenantId: tenant,
      version: "1.0.0",
      generate: async () => fakeTemplate,
    });
    const res = await client.callTool({
      name: "hypercrawl_generate",
      arguments: { url: "https://www.reddit.com/r/news/" },
    });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    expect(text).toContain("reddit_extract_posts");
    expect(await reg.findByDomain(tenant, "www.reddit.com")).toHaveLength(1);
  });

  it("hypercrawl_cookie_sync returns the cookies pulled via getCookies", async () => {
    const client = await connectedClient({
      fetchHtml: async () => "",
      version: "1.0.0",
      getCookies: async (domain) => [
        { name: "session", value: "abc", domain, path: "/" },
        { name: "csrf", value: "xyz", domain, path: "/" },
      ],
    });
    const res = await client.callTool({ name: "hypercrawl_cookie_sync", arguments: { domain: "github.com" } });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    expect(text).toContain("github.com");
    expect(text).toContain("2");
    expect(text).toContain("session");
    expect(text).toContain("csrf");
  });

  it("hypercrawl_cookie_sync returns isError when no bridge is configured", async () => {
    const client = await connectedClient({
      fetchHtml: async () => "",
      version: "1.0.0",
    });
    const res = await client.callTool({ name: "hypercrawl_cookie_sync", arguments: { domain: "github.com" } });
    expect(res.isError).toBe(true);
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    expect(text).toMatch(/bridge/i);
  });

  it("hypercrawl_data fast-path replays a stored API template browserlessly", async () => {
    const tenant = "t-data-replay";
    const now = "2026-05-27T00:00:00.000Z";
    const meta: ApiMeta = {
      domain: "api.test",
      url_pattern: "/items",
      type: "api",
      version: 1,
      generated_at: now,
      request: { url: "https://api.test/items.json", method: "GET", headers: {} },
    };
    await reg.upsertApiTemplate(tenant, meta);
    let fetchCalled = false;
    const replayApi = vi.fn(async (req: ApiMeta["request"]) => ({
      ok: true,
      status: 200,
      data: { items: [1, 2, 3], replayedUrl: req.url },
    }));
    const client = await connectedClient({
      // fetchHtml must NEVER be invoked on the fast path.
      fetchHtml: async () => {
        fetchCalled = true;
        return "<html></html>";
      },
      tenantId: tenant,
      version: "1.0.0",
      replayApi,
      responseCache: new ResponseCache({ ttlMs: 1_000, maxEntries: 10 }),
    });
    const first = await client.callTool({
      name: "hypercrawl_data",
      arguments: { url: "https://api.test/items", needle: "items" },
    });
    const second = await client.callTool({
      name: "hypercrawl_data",
      arguments: { url: "https://api.test/items", needle: "items" },
    });
    const firstParsed = JSON.parse((first.content as { type: string; text: string }[])[0]!.text) as {
      source: string;
      data: { items: number[]; replayedUrl: string };
    };
    const secondParsed = JSON.parse((second.content as { type: string; text: string }[])[0]!.text) as {
      cached: boolean;
    };
    expect(firstParsed.source).toBe("api-replay");
    expect(firstParsed.data).toEqual({ items: [1, 2, 3], replayedUrl: "https://api.test/items.json" });
    expect(secondParsed.cached).toBe(true);
    expect(replayApi).toHaveBeenCalledOnce();
    expect(fetchCalled).toBe(false);
  });

  it("hypercrawl_data never caches credentialed stored templates", async () => {
    const tenant = "t-data-replay";
    await reg.upsertApiTemplate(tenant, {
      domain: "private.test",
      url_pattern: "/account",
      type: "api",
      version: 1,
      generated_at: "2026-05-27T00:00:00.000Z",
      request: {
        url: "https://private.test/account.json",
        method: "GET",
        headers: { Cookie: "stored-session" },
      },
    });
    const replayApi = vi.fn(async () => ({ ok: true, status: 200, data: { private: true } }));
    const client = await connectedClient({
      tenantId: tenant,
      version: "1.0.0",
      fetchHtml: async () => "unused",
      replayApi,
      responseCache: new ResponseCache({ ttlMs: 1_000, maxEntries: 10 }),
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await client.callTool({
        name: "hypercrawl_data",
        arguments: { url: "https://private.test/account", needle: "private" },
      });
      const parsed = JSON.parse((response.content as { type: string; text: string }[])[0]!.text) as {
        cached?: boolean;
      };
      expect(parsed.cached).not.toBe(true);
    }
    expect(replayApi).toHaveBeenCalledTimes(2);
  });

  it("hypercrawl_data falls through to hydration when no template is stored", async () => {
    const html =
      '<main><h1>Listing</h1></main><script id="__NEXT_DATA__" type="application/json">{"props":{"sku":"WIDGET"}}</script>';
    const client = await connectedClient({
      fetchHtml: async () => html,
      version: "1.0.0",
    });
    const res = await client.callTool({
      name: "hypercrawl_data",
      arguments: { url: "https://shop.test/p", needle: "WIDGET" },
    });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    const parsed = JSON.parse(text) as {
      source: string;
      embedded: { source: string; data: unknown }[];
    };
    expect(parsed.source).toBe("hydration");
    const next = parsed.embedded.find((r) => r.source === "__NEXT_DATA__");
    expect(next?.data).toEqual({ props: { sku: "WIDGET" } });
  });

  it("hypercrawl_data with learn=true persists the learned API for future browserless replay", async () => {
    const tenant = "t-data-learn";
    const html =
      '<main><h1>Listing</h1></main><script id="__NEXT_DATA__" type="application/json">{"props":{"sku":"WIDGET"}}</script>';
    let learnArgs: { url: string; needle: string } | undefined;
    const client = await connectedClient({
      fetchHtml: async () => html,
      tenantId: tenant,
      version: "1.0.0",
      // Injected learn pass: no real browser; returns the discovered data API.
      learnApi: async (url, needle) => {
        learnArgs = { url, needle };
        return { url: "https://api.shop.test/p.json", method: "GET", headers: {} };
      },
    });
    const res = await client.callTool({
      name: "hypercrawl_data",
      arguments: { url: "https://shop.test/p", needle: "WIDGET", learn: true },
    });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    const parsed = JSON.parse(text) as { source: string; learned: boolean };
    expect(parsed.source).toBe("hydration");
    expect(parsed.learned).toBe(true);
    expect(learnArgs).toEqual({ url: "https://shop.test/p", needle: "WIDGET" });
    // The API template was persisted, keyed by host/path — next call can replay it.
    // storeApiTemplate is fire-and-forget in the waterfall; give the async upsert
    // a tick to commit before asserting persistence.
    await new Promise((r) => setTimeout(r, 50));
    const stored = await reg.findApiTemplate(tenant, "shop.test", "/p");
    expect(stored?.meta.request.url).toBe("https://api.shop.test/p.json");
  });

  it("hypercrawl_data does NOT learn when learn is omitted (no recording pass)", async () => {
    const tenant = "t-data-nolearn";
    const html =
      '<main><h1>Listing</h1></main><script id="__NEXT_DATA__" type="application/json">{"props":{"sku":"WIDGET"}}</script>';
    let learnCalled = false;
    const client = await connectedClient({
      fetchHtml: async () => html,
      tenantId: tenant,
      version: "1.0.0",
      learnApi: async () => {
        learnCalled = true;
        return { url: "https://api.shop.test/p.json", method: "GET", headers: {} };
      },
    });
    await client.callTool({
      name: "hypercrawl_data",
      arguments: { url: "https://shop.test/p", needle: "WIDGET" },
    });
    expect(learnCalled).toBe(false);
    expect(await reg.findApiTemplate(tenant, "shop.test", "/p")).toBeNull();
  });

  it("registers hypercrawl_agent", async () => {
    const client = await connectedClient({ fetchHtml: async () => "", version: "1.0.0" });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("hypercrawl_agent");
  });

  it("hypercrawl_agent runs the injected runAgent and returns its JSON result", async () => {
    let seenConfig: { goal: string; startUrl: string; guard: { allowDomains: string[]; allowActions: string[]; maxSteps: number; maxUsd: number } } | undefined;
    const client = await connectedClient({
      fetchHtml: async () => "",
      version: "1.0.0",
      runAgent: async (config) => {
        seenConfig = config as typeof seenConfig;
        return {
          data: { found: 3 },
          transcript: [],
          finalUrl: "https://example.com/results",
          finalMarkdown: "# Results",
          stoppedReason: "finished" as const,
          steps: 2,
          usdSpent: 0.05,
        };
      },
    });
    const res = await client.callTool({
      name: "hypercrawl_agent",
      arguments: {
        url: "https://example.com/search",
        goal: "find the thing",
        allowActions: ["navigate", "read_page", "finish"],
        maxSteps: 9,
        maxUsd: 0.5,
      },
    });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    const parsed = JSON.parse(text) as { stoppedReason: string; data: { found: number } };
    expect(parsed.stoppedReason).toBe("finished");
    expect(parsed.data).toEqual({ found: 3 });
    // arg->config wiring: goal, startUrl, defaulted allowDomains=[host], explicit caps + allowActions
    expect(seenConfig?.goal).toBe("find the thing");
    expect(seenConfig?.startUrl).toBe("https://example.com/search");
    expect(seenConfig?.guard.allowDomains).toEqual(["example.com"]);
    expect(seenConfig?.guard.allowActions).toEqual(["navigate", "read_page", "finish"]);
    expect(seenConfig?.guard.maxSteps).toBe(9);
    expect(seenConfig?.guard.maxUsd).toBe(0.5);
  });

  it("hypercrawl_agent with driver:'vision' runs the injected runVisionLoop, NOT runAgent", async () => {
    // The vision path (Batch 3) routes to runVisionLoop with a VisionLoopConfig and must
    // NOT touch the DOM runAgent. We inject BOTH seams and assert only the vision one fired.
    let visionConfig:
      | { goal: string; url: string; maxSteps: number; maxUsd: number; backend?: string; headless?: boolean }
      | undefined;
    let domRan = false;
    const client = await connectedClient({
      fetchHtml: async () => "",
      version: "1.0.0",
      runAgent: async () => {
        domRan = true;
        return {
          data: {}, transcript: [], finalUrl: "", finalMarkdown: "",
          stoppedReason: "finished" as const, steps: 0, usdSpent: 0,
        };
      },
      runVisionLoop: async (config) => {
        visionConfig = config as typeof visionConfig;
        return {
          stoppedReason: "end_turn" as const,
          steps: 3,
          usdSpent: 0.02,
          finalUrl: "https://example.com/app",
          finalText: "did the visual thing",
          transcript: [],
        };
      },
    });
    const res = await client.callTool({
      name: "hypercrawl_agent",
      arguments: {
        url: "https://example.com/app",
        goal: "click the canvas button",
        driver: "vision",
        maxSteps: 7,
        maxUsd: 0.3,
        backend: "puppeteer",
        headless: false,
      },
    });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    const parsed = JSON.parse(text) as { stoppedReason: string; finalText: string; steps: number };
    // The vision loop's result shape is returned verbatim (stoppedReason/finalText/steps).
    expect(parsed.stoppedReason).toBe("end_turn");
    expect(parsed.finalText).toBe("did the visual thing");
    expect(parsed.steps).toBe(3);
    // The DOM agent must NOT have run.
    expect(domRan).toBe(false);
    // arg->VisionLoopConfig wiring: goal, url, explicit caps, threaded backend/headless.
    expect(visionConfig?.goal).toBe("click the canvas button");
    expect(visionConfig?.url).toBe("https://example.com/app");
    expect(visionConfig?.maxSteps).toBe(7);
    expect(visionConfig?.maxUsd).toBe(0.3);
    expect(visionConfig?.backend).toBe("puppeteer");
    expect(visionConfig?.headless).toBe(false);
  });

  it("hypercrawl_agent defaults to the DOM driver when driver is omitted (vision seam untouched)", async () => {
    // Omitting `driver` must keep the DEFAULT DOM behavior byte-for-byte: runAgent fires,
    // runVisionLoop never does. This guards the spec's "default unchanged" invariant.
    let domRan = false;
    let visionRan = false;
    const client = await connectedClient({
      fetchHtml: async () => "",
      version: "1.0.0",
      runAgent: async () => {
        domRan = true;
        return {
          data: { ok: true }, transcript: [], finalUrl: "https://x.test/", finalMarkdown: "",
          stoppedReason: "finished" as const, steps: 1, usdSpent: 0.01,
        };
      },
      runVisionLoop: async () => {
        visionRan = true;
        return {
          stoppedReason: "end_turn" as const, steps: 0, usdSpent: 0,
          finalUrl: "", finalText: "", transcript: [],
        };
      },
    });
    await client.callTool({
      name: "hypercrawl_agent",
      arguments: { url: "https://x.test/go", goal: "do it" },
    });
    expect(domRan).toBe(true);
    expect(visionRan).toBe(false);
  });

  it("hypercrawl_agent advertises the driver enum (dom|vision) in its input schema", async () => {
    const client = await connectedClient({ fetchHtml: async () => "", version: "1.0.0" });
    const { tools } = await client.listTools();
    const agent = tools.find((t) => t.name === "hypercrawl_agent");
    expect(agent).toBeTruthy();
    // The driver property exists and enumerates exactly dom|vision.
    const driverProp = (agent!.inputSchema as {
      properties?: Record<string, { enum?: string[] }>;
    }).properties?.driver;
    expect(driverProp).toBeTruthy();
    expect(driverProp!.enum).toEqual(expect.arrayContaining(["dom", "vision"]));
  });

  // ---------------------------------------------------------------------------
  // hypercrawl_apply (Batch 4 consumer). These assert the CONSUMER surface + the
  // safety contract being exposed correctly — the load-bearing gate itself is
  // unit-tested over the orchestrator core in @hypercrawl/agent's
  // execute-application.test.ts. Here we prove: the tool is registered, it forwards
  // confirm VERBATIM through the injected seam (never defaulting it true), it returns
  // the orchestrator's result verbatim, and its description/schema advertise the
  // no-submit-without-confirm contract.
  // ---------------------------------------------------------------------------

  it("registers hypercrawl_apply", async () => {
    const client = await connectedClient({ fetchHtml: async () => "", version: "1.0.0" });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("hypercrawl_apply");
  });

  it("hypercrawl_apply (no confirm) forwards a DRY-RUN config and returns the preview verbatim", async () => {
    // The MCP layer must NOT inject confirm. When the caller omits it, the orchestrator's
    // dry-run default applies — so the forwarded config carries confirm undefined (never true),
    // and the injected seam (standing in for the real orchestrator) returns a dry-run preview.
    let seenConfig:
      | { url: string; profile: { fields: Record<string, string> }; confirm?: boolean; backend?: string }
      | undefined;
    const client = await connectedClient({
      fetchHtml: async () => "",
      version: "1.0.0",
      executeApplication: async (config) => {
        seenConfig = config as typeof seenConfig;
        return {
          mode: "dry-run" as const,
          plan: {
            url: config.url,
            filledFields: [
              { selector: "#name", value: "Ada Lovelace", profileKey: "fullName", fieldName: "Full Name" },
            ],
            unmatchedProfileKeys: [],
            submitTarget: { control: { ref: "e3", name: "Submit Application" } },
            screenshot: "FILLEDSHOT",
          },
          screenshot: "FILLEDSHOT",
        };
      },
    });
    const res = await client.callTool({
      name: "hypercrawl_apply",
      arguments: {
        url: "https://fixture.test/apply",
        profile: { fields: { fullName: "Ada Lovelace", email: "ada@x.com" } },
      },
    });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    const parsed = JSON.parse(text) as { mode: string; plan: { filledFields: unknown[] } };
    expect(parsed.mode).toBe("dry-run");
    expect(parsed.plan.filledFields).toHaveLength(1);
    // ‼️ The MCP layer never defaults confirm to true: an omitted confirm stays undefined.
    expect(seenConfig?.confirm).toBeUndefined();
    expect(seenConfig?.url).toBe("https://fixture.test/apply");
    expect(seenConfig?.profile.fields).toEqual({ fullName: "Ada Lovelace", email: "ada@x.com" });
  });

  it("hypercrawl_apply forwards confirm:true verbatim and returns the submission result", async () => {
    // confirm:true is the ONLY path that lets the orchestrator submit. The MCP layer threads it
    // through unchanged; here the injected seam observes confirm===true and returns a submitted
    // outcome, which the tool relays verbatim.
    let seenConfirm: boolean | undefined;
    const client = await connectedClient({
      fetchHtml: async () => "",
      version: "1.0.0",
      executeApplication: async (config) => {
        seenConfirm = config.confirm;
        return {
          mode: "submitted" as const,
          plan: {
            url: config.url,
            filledFields: [],
            unmatchedProfileKeys: [],
            submitTarget: { control: { ref: "e3", name: "Submit Application" } },
            screenshot: "FILLEDSHOT",
          },
          result: {
            finalUrl: "https://fixture.test/thanks",
            finalMarkdown: "# Thanks for applying",
            screenshot: "RESULTSHOT",
          },
        };
      },
    });
    const res = await client.callTool({
      name: "hypercrawl_apply",
      arguments: {
        url: "https://fixture.test/apply",
        profile: { fields: { fullName: "Ada Lovelace" } },
        confirm: true,
        backend: "puppeteer",
        headless: false,
        driver: "dom",
        maxSteps: 5,
        maxUsd: 0.25,
      },
    });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    const parsed = JSON.parse(text) as { mode: string; result: { finalMarkdown: string } };
    expect(parsed.mode).toBe("submitted");
    expect(parsed.result.finalMarkdown).toContain("Thanks for applying");
    // The gate input was forwarded verbatim.
    expect(seenConfirm).toBe(true);
  });

  it("hypercrawl_apply threads engine selection + context + profile.answers into the config", async () => {
    let seen:
      | {
          backend?: string;
          headless?: boolean;
          driver?: string;
          context?: string;
          maxSteps?: number;
          maxUsd?: number;
          profile: { fields: Record<string, string>; answers?: { question: string; answer: string }[] };
        }
      | undefined;
    const client = await connectedClient({
      fetchHtml: async () => "",
      version: "1.0.0",
      executeApplication: async (config) => {
        seen = config as typeof seen;
        return {
          mode: "dry-run" as const,
          plan: {
            url: config.url, filledFields: [], unmatchedProfileKeys: [],
            submitTarget: {}, screenshot: "S",
          },
          screenshot: "S",
        };
      },
    });
    await client.callTool({
      name: "hypercrawl_apply",
      arguments: {
        url: "https://fixture.test/apply",
        profile: {
          fields: { fullName: "Ada" },
          answers: [{ question: "Why?", answer: "Because." }],
        },
        context: "Be concise.",
        backend: "puppeteer",
        headless: false,
        driver: "vision",
        maxSteps: 8,
        maxUsd: 0.4,
      },
    });
    expect(seen?.backend).toBe("puppeteer");
    expect(seen?.headless).toBe(false);
    expect(seen?.driver).toBe("vision");
    expect(seen?.context).toBe("Be concise.");
    expect(seen?.maxSteps).toBe(8);
    expect(seen?.maxUsd).toBe(0.4);
    expect(seen?.profile.answers).toEqual([{ question: "Why?", answer: "Because." }]);
  });

  it("hypercrawl_apply rejects an invalid url without invoking the orchestrator", async () => {
    let ran = false;
    const client = await connectedClient({
      fetchHtml: async () => "",
      version: "1.0.0",
      executeApplication: async () => {
        ran = true;
        return {
          mode: "dry-run" as const,
          plan: { url: "", filledFields: [], unmatchedProfileKeys: [], submitTarget: {}, screenshot: "" },
          screenshot: "",
        };
      },
    });
    // The MCP SDK's zod layer rejects a non-URL string before our handler runs; either way the
    // orchestrator must never fire on a bad url.
    await client
      .callTool({
        name: "hypercrawl_apply",
        arguments: { url: "not-a-url", profile: { fields: {} } },
      })
      .catch(() => undefined);
    expect(ran).toBe(false);
  });

  it("hypercrawl_apply's description plainly states it does NOT submit unless confirm:true", async () => {
    const client = await connectedClient({ fetchHtml: async () => "", version: "1.0.0" });
    const { tools } = await client.listTools();
    const apply = tools.find((t) => t.name === "hypercrawl_apply");
    expect(apply).toBeTruthy();
    const desc = (apply!.description ?? "").toLowerCase();
    // The safety contract must be explicit in the surfaced description.
    expect(desc).toContain("confirm");
    expect(desc).toMatch(/does not submit|not submit/);
    expect(desc).toContain("dry-run");
  });

  it("hypercrawl_apply advertises confirm + the profile shape in its input schema", async () => {
    const client = await connectedClient({ fetchHtml: async () => "", version: "1.0.0" });
    const { tools } = await client.listTools();
    const apply = tools.find((t) => t.name === "hypercrawl_apply");
    expect(apply).toBeTruthy();
    const props = (apply!.inputSchema as {
      properties?: Record<string, unknown>;
    }).properties;
    expect(props).toBeTruthy();
    // The gate input is advertised.
    expect(props!.confirm).toBeTruthy();
    // The profile object is advertised.
    expect(props!.profile).toBeTruthy();
    // The driver enum is advertised (dom|vision), like the agent tool.
    const driverProp = props!.driver as { enum?: string[] } | undefined;
    expect(driverProp?.enum).toEqual(expect.arrayContaining(["dom", "vision"]));
  });
});

// hypercrawl_platform — the DIRECTLY-ADDRESSED entry point. The acquire() ladder only
// reaches a provider when handed a URL, so capabilities like `search` ("search Reddit for X"
// has no URL) were unreachable. These assert the tool is registered and that BOTH failure
// paths name what IS available, so a wrong call teaches the caller the right one.
describe.skipIf(!RUN)("hypercrawl_platform", () => {
  const deps = { fetchHtml: async () => "<html></html>", version: "0.0.0" };
  const textOf = (res: Awaited<ReturnType<Client["callTool"]>>): string =>
    (res.content as { type: string; text: string }[])[0]!.text;

  it("is registered", async () => {
    const client = await connectedClient(deps);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("hypercrawl_platform");
  });

  it("names the available providers when the platform is unknown", async () => {
    const client = await connectedClient(deps);
    const res = await client.callTool({
      name: "hypercrawl_platform",
      arguments: { platform: "nosuchplatform", capability: "posts" },
    });
    expect(textOf(res)).toContain("no provider");
    expect(textOf(res)).toContain("reddit");
  });

  it("names the supported capabilities when the capability is unsupported", async () => {
    const client = await connectedClient(deps);
    const res = await client.callTool({
      name: "hypercrawl_platform",
      arguments: { platform: "beehiiv", capability: "followers" },
    });
    expect(textOf(res)).toContain("does not support");
    expect(textOf(res)).toContain("posts");
  });

  it("refuses a url/platform pair that would execute a provider other than the one validated", async () => {
    const client = await connectedClient(deps);
    const res = await client.callTool({
      name: "hypercrawl_platform",
      arguments: {
        platform: "reddit",
        capability: "posts",
        url: "https://x.beehiiv.com/p/a",
      },
    });
    expect(textOf(res)).toContain("conflicting request");
    expect(textOf(res)).toContain("beehiiv");
    expect(textOf(res)).toContain("reddit");
  });
});

// platformUrlMismatch — hypercrawl_platform validates `capability` against the provider
// named by `platform`, but platformFetch() routes on `url` FIRST. Without this guard a
// mismatched pair validates one provider and silently executes another. Pure; always runs.
describe("platformUrlMismatch — two-key addressing guard", () => {
  it("rejects a url whose provider is not the requested platform, naming BOTH", () => {
    const msg = platformUrlMismatch("reddit", "https://x.beehiiv.com/p/a");
    expect(msg).toBeTruthy();
    expect(msg!).toContain("beehiiv"); // the url's provider — the one that WOULD run
    expect(msg!).toContain("reddit"); // the platform that was requested + validated
    expect(msg!).toContain("https://x.beehiiv.com/p/a");
  });

  it("allows a url on the requested platform's own domain", () => {
    expect(platformUrlMismatch("reddit", "https://www.reddit.com/r/test")).toBeNull();
    expect(platformUrlMismatch("linkedin", "https://www.linkedin.com/in/ada")).toBeNull();
  });

  it("allows a url-less (directly-addressed) request", () => {
    expect(platformUrlMismatch("reddit", undefined)).toBeNull();
  });

  it("rejects a url no provider handles rather than running the named platform on it", () => {
    const msg = platformUrlMismatch("reddit", "https://example.com/a");
    expect(msg).toBeTruthy();
    expect(msg!).toContain("NO provider");
    expect(msg!).toContain("reddit");
  });
});

// buildApplyConfig — the shared confirm-threading helper used by BOTH the hypercrawl_apply
// MCP tool and the REST `POST /apply` route (Batch 5). Pure; no registry/container needed.
// This is the load-bearing safety unit at the config-build layer: no caller surface may default
// `confirm` to true, and an omitted confirm must stay omitted (=> the orchestrator's dry-run).
describe("buildApplyConfig — shared apply config (verbatim confirm threading)", () => {
  const profile = { fields: { fullName: "A", email: "a@b.co" } };

  it("omits confirm entirely when the caller did not supply it (dry-run default preserved)", () => {
    const cfg = buildApplyConfig({ url: "https://x.test/apply", profile });
    expect(cfg.url).toBe("https://x.test/apply");
    expect(cfg.profile).toBe(profile);
    expect("confirm" in cfg).toBe(false); // never injected → orchestrator defaults to dry-run
  });

  it("forwards confirm:false verbatim (still dry-run, never true)", () => {
    const cfg = buildApplyConfig({ url: "https://x.test/apply", profile, confirm: false });
    expect(cfg.confirm).toBe(false);
  });

  it("forwards confirm:true verbatim (the ONLY way a real submit can be requested)", () => {
    const cfg = buildApplyConfig({ url: "https://x.test/apply", profile, confirm: true });
    expect(cfg.confirm).toBe(true);
  });

  it("threads engine/context/budget options only when present", () => {
    const cfg = buildApplyConfig({
      url: "https://x.test/apply",
      profile,
      context: "be concise",
      backend: "puppeteer",
      headless: false,
      driver: "vision",
      maxSteps: 12,
      maxUsd: 0.5,
    });
    expect(cfg).toMatchObject({
      context: "be concise",
      backend: "puppeteer",
      headless: false,
      driver: "vision",
      maxSteps: 12,
      maxUsd: 0.5,
    });
    // omitted optionals are absent, not undefined-valued
    expect("storageState" in cfg).toBe(false);
  });
});

describe.skipIf(!RUN)("auth tools", () => {
  const base = { fetchHtml: async () => "<html></html>", version: "1.0.0" };
  const textOf = (res: Awaited<ReturnType<Client["callTool"]>>): string =>
    (res.content as { type: string; text: string }[])[0]!.text;

  it("registers auth_save and auth_list", async () => {
    const client = await connectedClient(base);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("hypercrawl_auth_save");
    expect(names).toContain("hypercrawl_auth_list");
  });

  it("auth_list returns a string payload without throwing", async () => {
    const client = await connectedClient({
      ...base,
      authList: async () => [{ domain: "linkedin.com", cookieCount: 4, savedAt: "2026-01-01" }],
    });
    const res = await client.callTool({ name: "hypercrawl_auth_list", arguments: {} });
    expect(textOf(res)).toBeTypeOf("string");
    expect(textOf(res)).toContain("linkedin.com");
  });

  // The auth capabilities are INJECTED (mcp-server cannot import them from the CLI —
  // the CLI already depends on mcp-server, so that would be a cycle). Unwired, they
  // must say so rather than look like a domain with no saved session.
  it("says auth is unwired rather than reporting zero saved sessions", async () => {
    const client = await connectedClient(base);
    const res = await client.callTool({ name: "hypercrawl_auth_list", arguments: {} });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/not wired|unavailable/i);
  });

  it("auth_save reports the captured cookie count", async () => {
    const client = await connectedClient({
      ...base,
      authSave: async (domain: string) => ({ domain, cookieCount: 7 }),
    });
    const res = await client.callTool({
      name: "hypercrawl_auth_save",
      arguments: { domain: "linkedin.com" },
    });
    expect(textOf(res)).toContain("7");
  });
});
