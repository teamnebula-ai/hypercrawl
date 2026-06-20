import { describe, it, expect, beforeAll, afterAll } from "vitest";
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
import { createServer } from "./index.js";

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
  const server = createServer({ registry: reg, tenantId: T, ...deps });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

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

  it("lists all 6 registered tools", async () => {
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
    let replayedUrl: string | undefined;
    const client = await connectedClient({
      // fetchHtml must NEVER be invoked on the fast path.
      fetchHtml: async () => {
        fetchCalled = true;
        return "<html></html>";
      },
      tenantId: tenant,
      version: "1.0.0",
      replayApi: async (req) => {
        replayedUrl = req.url;
        return { ok: true, status: 200, data: { items: [1, 2, 3] } };
      },
    });
    const res = await client.callTool({
      name: "hypercrawl_data",
      arguments: { url: "https://api.test/items", needle: "items" },
    });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    const parsed = JSON.parse(text) as { source: string; data: { items: number[] } };
    expect(parsed.source).toBe("api-replay");
    expect(parsed.data).toEqual({ items: [1, 2, 3] });
    expect(replayedUrl).toBe("https://api.test/items.json");
    expect(fetchCalled).toBe(false);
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
});
