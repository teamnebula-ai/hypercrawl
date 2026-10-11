import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./index.js";

const network = vi.hoisted(() => ({
  requests: vi.fn(), body: "", status: 200,
}));
vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "8.8.8.8", family: 4 }] }));
vi.mock("node:http", async (original) => ({ ...await original<typeof import("node:http")>(), get: publicGet }));
vi.mock("node:https", async (original) => ({ ...await original<typeof import("node:https")>(), get: publicGet }));

function publicGet(url: URL, options: Record<string, any>, callback: (response: any) => void) {
  network.requests(url.href);
  const request = new EventEmitter() as any;
  request.destroy = (error: Error) => request.emit("error", error);
  queueMicrotask(() => options.lookup(url.hostname, {}, (error: Error | null) => {
    if (error) { request.emit("error", error); return; }
    const response = new PassThrough() as any;
    response.statusCode = network.status;
    response.headers = { "content-type": "text/html" };
    callback(response);
    response.end(network.body);
  }));
  return request;
}

let client: Client;
let server: ReturnType<typeof createServer>;
const browser = vi.fn(async () => "<h1>Saved session</h1>");
const session = vi.fn();
const recordRequest = vi.fn();
beforeEach(async () => {
  vi.stubEnv("DATABASE_URL", "");
  network.requests.mockClear(); network.status = 200;
  network.body = "<main><h1>Public docs</h1><p>Read these instructions.</p></main>";
  browser.mockClear(); session.mockClear(); recordRequest.mockClear();
  server = createServer({ version: "test", tenantId: "test", fetchHtml: browser,
    resolveStorageState: session, registry: { recordRequest } as never });
  client = new Client({ name: "public-read-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
});
afterEach(async () => {
  await Promise.all([client.close(), server.close()]);
  expect(browser).not.toHaveBeenCalled();
  expect(session).not.toHaveBeenCalled();
  expect(recordRequest).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
});
const call = (args: Record<string, unknown>) => client.callTool({ name: "hypercrawl_crawl_public", arguments: args });

describe("anonymous public crawl MCP tool", () => {
  it("advertises only a strict URL input and returns markdown without browser/session work", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "hypercrawl_crawl_public");
    expect(tool?.inputSchema).toMatchObject({ type: "object", additionalProperties: false, required: ["url"] });
    expect(Object.keys(tool!.inputSchema.properties!)).toEqual(["url"]);
    const result = await call({ url: "https://public.test/docs" });
    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "# Public docs\n\nRead these instructions." }]);
    expect(network.requests).toHaveBeenCalledExactlyOnceWith("https://public.test/docs");
  });

  it.each(["http://127.0.0.1/", "http://10.0.0.1/", "http://169.254.169.254/", "http://[::1]/", "file:///tmp/document"])("rejects %s before network work", async (url) => {
    const result = await call({ url });
    expect(result.isError).toBe(true);
    expect(network.requests).not.toHaveBeenCalled();
  });

  it.each([
    { actions: [{ type: "click", selector: "#submit" }] },
    { format: "html" }, { backend: "playwright" }, { headless: true },
  ])("rejects extra controls %j", async (controls) => {
    const result = await call({ url: "https://public.test", ...controls });
    expect(result.isError).toBe(true);
    expect(network.requests).not.toHaveBeenCalled();
  });

  it("rejects URLs over the input bound before network work", async () => {
    const result = await call({ url: `https://public.test/${"x".repeat(2048)}` });
    expect(result.isError).toBe(true);
    expect(network.requests).not.toHaveBeenCalled();
  });

  it.each([
    { body: "<html><body></body></html>", status: 200 },
    { body: "<p>Please complete the captcha to continue</p>", status: 200 },
    { body: "<h1>Just a moment</h1><p>Enable JavaScript and cookies to continue.</p>", status: 200 },
    { body: "<h1>Access denied</h1>", status: 200 },
    { body: "<h1>Access denied</h1>", status: 403 },
  ])("reports unusable content as an error without browser fallback: %j", async (page) => {
    network.body = page.body; network.status = page.status;
    const result = await call({ url: "https://public.test" });
    expect(result.isError).toBe(true);
    expect(network.requests).toHaveBeenCalledTimes(1);
  });
});
