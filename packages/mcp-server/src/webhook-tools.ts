import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ok, scopedTool, type ScopedToolDeps } from "./run-tools-common.js";

export interface WebhookView { id: string; event: string; url: string; enabled: boolean }
export type WebhookEvent = "run.succeeded" | "run.failed";
export interface WebhookToolsDeps extends ScopedToolDeps {
  createWebhook: (tenantId: string, input: { event: WebhookEvent; url: string; secret: string; enabled?: boolean }) => Promise<WebhookView>;
  listWebhooks: (tenantId: string, limit?: number) => Promise<WebhookView[]>;
}
const view = ({ id, event, url, enabled }: WebhookView) => ({ id, event, url, enabled });
export function registerWebhookTools(server: McpServer, deps: WebhookToolsDeps): void {
  server.registerTool("hypercrawl_webhook_create", {
    description: "Subscribe an HTTPS URL to signed run.succeeded or run.failed events. The signing secret is never returned.",
    inputSchema: { event: z.enum(["run.succeeded", "run.failed"]),
      url: z.string().url().refine((value) => /^https:\/\//i.test(value), { message: "Webhook URL must use HTTPS" }),
      secret: z.string().refine((value) => new TextEncoder().encode(value).byteLength >= 32, { message: "Signing secret must contain at least 32 bytes" }),
      enabled: z.boolean().optional() },
  }, async ({ event, url, secret, enabled }) => scopedTool(deps, "hypercrawl_webhook_create", async (tenant) =>
    ok(view(await deps.createWebhook(tenant, { event, url, secret, ...(enabled !== undefined ? { enabled } : {}) })))));
  server.registerTool("hypercrawl_webhook_list", {
    description: "List the current tenant's webhook subscriptions without signing secrets.",
    inputSchema: { limit: z.number().int().positive().max(100).optional() },
  }, async ({ limit }) => scopedTool(deps, "hypercrawl_webhook_list", async (tenant) => ok((await deps.listWebhooks(tenant, limit)).map(view))));
}
