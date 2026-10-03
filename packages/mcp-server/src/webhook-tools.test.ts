import { afterEach, describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerWebhookTools, type WebhookToolsDeps } from "./webhook-tools.js";

const id = "44444444-4444-4444-8444-444444444444", secret = "0123456789abcdef0123456789abcdef";
const args = { event: "run.succeeded", url: "https://example.test/hook", secret };
const handles: Array<{ client: Client; server: McpServer }> = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(handles.splice(0).map(async ({ client, server }) => { await client.close(); await server.close(); })); });
function fakes(overrides: Partial<WebhookToolsDeps> = {}): WebhookToolsDeps {
  const row = { id, event: "run.succeeded", url: args.url, enabled: false, secret, tenantId: "fixture-private-tenant" };
  return { tenantId: "A", createWebhook: vi.fn(async () => row), listWebhooks: vi.fn(async () => [row]), onError: vi.fn(), ...overrides };
}
async function connect(deps: WebhookToolsDeps) {
  const server = new McpServer({ name: "webhook-test", version: "0" }); registerWebhookTools(server, deps);
  const [a, b] = InMemoryTransport.createLinkedPair(), client = new Client({ name: "caller", version: "0" });
  handles.push({ client, server }); await Promise.all([server.connect(a), client.connect(b)]); return client;
}
function output(reply: Awaited<ReturnType<Client["callTool"]>>) {
  return { error: reply.isError === true, text: (reply.content as Array<{ text?: string }>)[0]?.text ?? "" };
}

describe("webhook MCP controllers", () => {
  it("passes the secret and explicit disabled state without exposing private extra fields", async () => {
    const deps = fakes(), client = await connect(deps);
    const create = output(await client.callTool({ name: "hypercrawl_webhook_create", arguments: { ...args, enabled: false } }));
    expect(deps.createWebhook).toHaveBeenCalledWith("A", { ...args, enabled: false });
    expect(JSON.parse(create.text)).toEqual({ id, event: args.event, url: args.url, enabled: false });
    const list = output(await client.callTool({ name: "hypercrawl_webhook_list", arguments: { limit: 8 } }));
    expect(deps.listWebhooks).toHaveBeenCalledWith("A", 8);
    expect(JSON.parse(list.text)).toEqual([{ id, event: args.event, url: args.url, enabled: false }]);
    expect(create.text + list.text).not.toContain(secret); expect(create.text + list.text).not.toContain("fixture-private");
  });

  it("measures signing-key strength in UTF-8 bytes", async () => {
    const deps = fakes(), client = await connect(deps), unicodeSecret = "🔑".repeat(8);
    expect(unicodeSecret.length).toBe(16);
    expect(output(await client.callTool({ name: "hypercrawl_webhook_create", arguments: { ...args, secret: unicodeSecret } })).error).toBe(false);
    expect(deps.createWebhook).toHaveBeenCalledWith("A", { ...args, secret: unicodeSecret });
  });

  it("resolves tenant at create and list time and retains absent optional fields", async () => {
    let tenant = "A"; const deps = fakes({ tenantId: () => tenant }), client = await connect(deps);
    await client.callTool({ name: "hypercrawl_webhook_create", arguments: args }); tenant = "B";
    await client.callTool({ name: "hypercrawl_webhook_list", arguments: {} });
    expect(deps.createWebhook).toHaveBeenCalledWith("A", args); expect(deps.listWebhooks).toHaveBeenCalledWith("B", undefined);
  });

  it.each([
    { event: "run.done" }, { url: "not-a-url" }, { url: "http://example.test/hook" },
    { secret: "short" }, { secret: "🔑".repeat(7) }, { enabled: "false" },
  ])("rejects invalid subscription %j before store access", async (invalid) => {
    const deps = fakes(), client = await connect(deps);
    expect(output(await client.callTool({ name: "hypercrawl_webhook_create", arguments: { ...args, ...invalid } })).error).toBe(true);
    expect(deps.createWebhook).not.toHaveBeenCalled();
  });

  it.each(["", () => { throw new Error("fixture-private-scope"); }])("fails closed for invalid scope %j", async (tenantId) => {
    const deps = fakes({ tenantId }), client = await connect(deps);
    for (const [name, input] of [["hypercrawl_webhook_create", args], ["hypercrawl_webhook_list", {}]] as const) {
      expect(output(await client.callTool({ name, arguments: input }))).toEqual({ error: true, text: `${name} failed` });
    }
    expect(deps.createWebhook).not.toHaveBeenCalled(); expect(deps.listWebhooks).not.toHaveBeenCalled();
  });

  it("keeps signing-secret database errors internal on both write and list paths", async () => {
    const error = new Error(`Failed SQL params: ${secret}`), reject = vi.fn(async () => { throw error; });
    const deps = fakes({ createWebhook: reject, listWebhooks: reject }), client = await connect(deps);
    for (const [name, input] of [["hypercrawl_webhook_create", args], ["hypercrawl_webhook_list", {}]] as const) {
      expect(output(await client.callTool({ name, arguments: input }))).toEqual({ error: true, text: `${name} failed` });
      expect(deps.onError).toHaveBeenCalledWith(error, name);
    }
  });

  it.each([0, 101])("rejects list limit %j before the store", async (limit) => {
    const deps = fakes(), client = await connect(deps);
    expect(output(await client.callTool({ name: "hypercrawl_webhook_list", arguments: { limit } })).error).toBe(true);
    expect(deps.listWebhooks).not.toHaveBeenCalled();
  });
});
