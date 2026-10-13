import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { err, ok, scopedTool, type ScopedToolDeps } from "./run-tools-common.js";

export interface WebhookView { id: string; event: string; url: string; enabled: boolean }
export type WebhookEvent = "run.succeeded" | "run.failed";
export interface WebhookToolsDeps extends ScopedToolDeps {
  createWebhook: (tenantId: string, input: { event: WebhookEvent; url: string; secret: string; enabled?: boolean }) => Promise<WebhookView>;
  listWebhooks: (tenantId: string, limit?: number) => Promise<WebhookView[]>;
  /** null when the tenant has no webhook with that ID. */
  setWebhookEnabled: (tenantId: string, webhookId: string, enabled: boolean) => Promise<WebhookView | null>;
  /** Rows removed: 0 when the tenant has no webhook with that ID. */
  deleteWebhook: (tenantId: string, webhookId: string) => Promise<number>;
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
  server.registerTool("hypercrawl_webhook_set_enabled", {
    description: "Pause (enabled: false) or resume (enabled: true) one of the current tenant's webhook subscriptions. A paused webhook receives no new events.",
    inputSchema: { webhookId: z.string().uuid(), enabled: z.boolean() },
  }, async ({ webhookId, enabled }) => scopedTool(deps, "hypercrawl_webhook_set_enabled", async (tenant) => {
    const hook = await deps.setWebhookEnabled(tenant, webhookId, enabled);
    if (!hook) return err(`webhook '${webhookId}' not found`);
    return ok(view(hook));
  }));
  server.registerTool("hypercrawl_webhook_delete", {
    description: "Delete one of the current tenant's webhook subscriptions together with its delivery history. To stop it temporarily instead, use hypercrawl_webhook_set_enabled.",
    inputSchema: { webhookId: z.string().uuid() },
  }, async ({ webhookId }) => scopedTool(deps, "hypercrawl_webhook_delete", async (tenant) => {
    if ((await deps.deleteWebhook(tenant, webhookId)) === 0) return err(`webhook '${webhookId}' not found`);
    return ok({ webhookId, deleted: true });
  }));
}
