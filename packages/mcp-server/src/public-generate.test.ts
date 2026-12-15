import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Template } from "@hypercrawl/shared";
import { createRequestScopedServer, createServer, publicGenerateInput, type ServerDeps } from "./index.js";
import { generatePublicTemplate } from "./public-generate.js";
import { currentTenant, runWithTenant } from "./tenant-context.js";

const network = vi.hoisted(() => ({
  requests: vi.fn(), address: "8.8.8.8", status: 200, body: "", location: undefined as string | undefined,
}));
vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: network.address, family: 4 }] }));
vi.mock("node:http", async (original) => ({ ...await original<typeof import("node:http")>(), get: publicGet }));
vi.mock("node:https", async (original) => ({ ...await original<typeof import("node:https")>(), get: publicGet }));

function publicGet(url: URL, options: Record<string, any>, callback: (response: any) => void) {
  network.requests(url.href);
  expect(options.headers.Authorization).toBeUndefined();
  expect(options.headers.Cookie).toBeUndefined();
  const request = new EventEmitter() as any;
  queueMicrotask(() => options.lookup(url.hostname, {}, (error: Error | null) => {
    if (error) { request.emit("error", error); return; }
    const response = new PassThrough() as any;
    response.statusCode = network.status;
    response.headers = { "content-type": "text/html", ...(network.location ? { location: network.location } : {}) };
    callback(response);
    response.end(network.body);
  }));
  return request;
}

function templateFor(url: string): Template {
  const target = new URL(url);
  const domain = target.hostname;
  const url_pattern = `${domain}${target.pathname}`;
  const now = "2026-10-13T00:00:00.000Z";
  return { domain, url_pattern, template_version: "1.0.0", version: 1, hit_count: 0,
    created_at: now, updated_at: now, tools: [{ name: "extract_title", description: "Read a public title", inputSchema: {},
      _ghost_meta: { domain, url_pattern, version: 1, generated_at: now, type: "extract",
        selectors: { title: { primary: { method: "by_context", selector: "h1", confidence: 1 }, fallbacks: [] } },
      },
    }],
  };
}

let client: Client;
let deps: ServerDeps;
const resources: Array<{ client: Client; server: ReturnType<typeof createServer> }> = [];
const browser = vi.fn();
const session = vi.fn();
const account = vi.fn();
const agent = vi.fn();
const upsert = vi.fn();
const generate = vi.fn(async ({ url }: { url: string; html: string }) => templateFor(url));

async function connect(server: ReturnType<typeof createServer>) {
  const client = new Client({ name: "public-generation-test", version: "1" });
  resources.push({ client, server });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
beforeEach(async () => {
  vi.stubEnv("DATABASE_URL", "");
  vi.clearAllMocks();
  network.address = "8.8.8.8"; network.status = 200; network.location = undefined;
  network.body = "<main><h1>Public product</h1><p>Public product information.</p></main>";
  generate.mockImplementation(async ({ url }) => templateFor(url));
  upsert.mockResolvedValue(undefined);
  deps = { version: "test", tenantId: "tenant-a", fetchHtml: browser,
    resolveStorageState: session, accountList: account, runAgent: agent, generate,
    registry: { upsert } as never };
  client = await connect(createServer(deps));
});
afterEach(async () => {
  await Promise.all(resources.splice(0).flatMap(({ client, server }) => [client.close(), server.close()]));
  expect(browser).not.toHaveBeenCalled();
  expect(session).not.toHaveBeenCalled();
  expect(account).not.toHaveBeenCalled();
  expect(agent).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
});
const call = (args: Record<string, unknown>) => client.callTool({ name: "hypercrawl_generate_public", arguments: args });

describe("anonymous public template generation", () => {
  it("discovers a strict URL-only write tool and persists only the authenticated tenant's extract template", async () => {
    const tool = (await client.listTools()).tools.find((tool) => tool.name === "hypercrawl_generate_public");
    expect(tool?.inputSchema).toMatchObject({ type: "object", additionalProperties: false, required: ["url"],
      properties: { url: { type: "string", format: "uri", maxLength: 2048 } } });
    expect(Object.keys(tool!.inputSchema.properties!)).toEqual(["url"]);
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
    const url = "https://public.test/catalog";
    const result = await call({ url });
    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "Generated 1 public extract tools for public.test: extract_title." }]);
    expect(network.requests).toHaveBeenCalledExactlyOnceWith(url);
    expect(generate).toHaveBeenCalledExactlyOnceWith({ url, html: network.body, onUsdCost: expect.any(Function) });
    expect(upsert).toHaveBeenCalledExactlyOnceWith("tenant-a", templateFor(url));
    expect(publicGenerateInput.safeParse({ url, tenantId: "tenant-b" }).success).toBe(false);
  });

  it.each([
    {}, { url: "bad" }, { url: `https://public.test/${"x".repeat(2048)}` },
    ...["tenantId", "headers", "cookies", "actions", "backend", "headless", "storageState", "auth"].map((key) => ({ url: "https://public.test", [key]: "untrusted" })),
  ])("rejects invalid or extra input before network/model/storage work: %j", async (args) => {
    expect((await call(args)).isError).toBe(true);
    expect(network.requests).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it.each(["http://127.0.0.1/", "http://10.0.0.1/", "http://169.254.169.254/", "http://[::1]/", "file:///tmp/document", "https://user:secret@public.test/", "https://public.test:8443/"])("rejects unsafe target %s before network/model/storage work", async (url) => {
    expect((await call({ url })).isError).toBe(true);
    expect(network.requests).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it("rejects private DNS answers before generation", async () => {
    network.address = "127.0.0.1";
    expect((await call({ url: "https://public.test" })).isError).toBe(true);
    expect(generate).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it("refuses a cross-host redirect without a browser fallback or generation", async () => {
    network.status = 302; network.location = "http://169.254.169.254/latest/meta-data/";
    expect((await call({ url: "https://public.test/" })).isError).toBe(true);
    expect(network.requests.mock.calls).toEqual([["https://public.test/"]]);
    expect(generate).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it.each(["", "<html><body></body></html>", "<h1>Access denied</h1>", "<p>Please complete the captcha to continue</p>"])("rejects unreadable/challenge content before model usage: %s", async (body) => {
    network.body = body;
    expect((await call({ url: "https://public.test" })).isError).toBe(true);
    expect(generate).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it("fails without a configured generator before fetching", async () => {
    deps.generate = undefined;
    expect((await call({ url: "https://public.test" })).isError).toBe(true);
    expect(network.requests).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it.each(["click", "fill", "navigate", "api", "hydration"])("rejects a generated %s definition without storing any tools", async (type) => {
    generate.mockImplementation(async ({ url }) => {
      const template = templateFor(url);
      const meta = template.tools[0]!._ghost_meta;
      template.tools.push({ ...template.tools[0]!, _ghost_meta: { ...meta, type,
        ...(type === "api" ? { request: { method: "POST", url: "https://public.test/action", headers: {} } } : {}),
        ...(type === "hydration" ? { source: "json-ld" } : {}),
      } as never });
      return template;
    });
    expect((await call({ url: "https://public.test" })).isError).toBe(true);
    expect(upsert).not.toHaveBeenCalled();
  });

  it.each(["template-domain", "template-path", "tool-domain", "tool-path", "empty-tools", "invalid-template"])("rejects untrusted generator result %s before storage", async (change) => {
    generate.mockImplementation(async ({ url }) => {
      const template = templateFor(url);
      if (change === "template-domain") template.domain = "other.test";
      if (change === "template-path") template.url_pattern = "public.test/other";
      if (change === "tool-domain") template.tools[0]!._ghost_meta.domain = "other.test";
      if (change === "tool-path") template.tools[0]!._ghost_meta.url_pattern = "public.test/other";
      if (change === "empty-tools") template.tools = [];
      if (change === "invalid-template") return {} as Template;
      return template;
    });
    expect((await call({ url: "https://public.test" })).isError).toBe(true);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("reports model and registry failures without retries or a success claim", async () => {
    generate.mockRejectedValueOnce(new Error("fixture model unavailable"));
    expect((await call({ url: "https://public.test" })).isError).toBe(true);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(upsert).not.toHaveBeenCalled();
    upsert.mockRejectedValueOnce(new Error("fixture storage unavailable"));
    expect((await call({ url: "https://public.test" })).isError).toBe(true);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it("rejects a missing tenant before public fetch and captures the tenant through async work", async () => {
    await expect(generatePublicTemplate({ url: "https://public.test" }, { ...deps, tenantId: " " })).rejects.toThrow("tenant");
    expect(network.requests).not.toHaveBeenCalled();
    const scopedDeps = { ...deps, get tenantId() { return currentTenant() ?? "local"; } };
    const [a, b] = await Promise.all(["tenant-a", "tenant-b"].map(async (tenant) =>
      connect(runWithTenant(tenant, () => createRequestScopedServer(scopedDeps))),
    ));
    generate.mockImplementation(async ({ url }) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return templateFor(url);
    });
    const results = await Promise.all([a!, b!].map((client) => runWithTenant("unrelated-tenant", () =>
      client.callTool({ name: "hypercrawl_generate_public", arguments: { url: "https://public.test" } }),
    )));
    expect(results.every((result) => result.isError !== true)).toBe(true);
    expect(upsert.mock.calls.map(([tenant]) => tenant).sort()).toEqual(["tenant-a", "tenant-b"]);
    expect(currentTenant()).toBeUndefined();
  });
});
