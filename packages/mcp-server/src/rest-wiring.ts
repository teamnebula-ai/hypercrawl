/**
 * rest-wiring — build the REST façade's operations from the server deps, and the
 * OpenAPI document it serves. Keeps createRestFacade decoupled from the engine:
 * crawl/acquire/search here are thin adapters over deps.fetchHtml, the acquire
 * runner, and a SERP provider, each of which resolves the request tenant through
 * deps.tenantId's getter when run inside the façade's tenant context.
 */

import { htmlToMarkdown, getSerpProvider } from "@hypercrawl/core";
import { buildAcquireRunner, type ServerDeps } from "./index.js";
import type { RestFacadeDeps } from "./rest-facade.js";

export interface BuildRestFacadeOptions {
  /** Resolve a raw API key to its tenant, or null. Omit only when authDisabled. */
  resolveTenant?: (apiKey: string) => Promise<{ tenantId: string; permissions?: string[] } | null>;
  authDisabled?: boolean;
}

/** The static OpenAPI 3.1 document for the /v1 surface. */
export const REST_OPENAPI_SPEC = {
  openapi: "3.1.0",
  info: {
    title: "HyperCrawl REST",
    version: "1.0.0",
    description:
      "Tenant-scoped HTTP surface for non-MCP callers. Authenticate with an API key: " +
      "`Authorization: Bearer hc_...`.",
  },
  servers: [{ url: "/" }],
  components: {
    securitySchemes: { apiKey: { type: "http", scheme: "bearer" } },
  },
  security: [{ apiKey: [] }],
  paths: {
    "/v1/health": {
      get: { summary: "Liveness probe", security: [], responses: { "200": { description: "ok" } } },
    },
    "/v1/crawl": {
      post: {
        summary: "Fetch one URL as markdown (or html)",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["url"],
                properties: {
                  url: { type: "string", format: "uri" },
                  format: { type: "string", enum: ["markdown", "html"] },
                },
              },
            },
          },
        },
        responses: { "200": { description: "the page content" }, "401": { description: "bad API key" } },
      },
    },
    "/v1/acquire": {
      post: {
        summary: "Run the acquire() ladder on one URL (structured data)",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["url"],
                properties: {
                  url: { type: "string", format: "uri" },
                  intent: { type: "string", enum: ["markdown", "data"] },
                },
              },
            },
          },
        },
        responses: { "200": { description: "the acquired payload" }, "401": { description: "bad API key" } },
      },
    },
    "/v1/search": {
      post: {
        summary: "Web search via a SERP provider",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["query"],
                properties: {
                  query: { type: "string" },
                  provider: { type: "string", enum: ["duckduckgo", "bing", "brave", "searxng"] },
                },
              },
            },
          },
        },
        responses: { "200": { description: "organic results" }, "401": { description: "bad API key" } },
      },
    },
  },
} as const;

/** Build the façade's operation deps from the server deps. */
export function buildRestFacadeDeps(
  deps: ServerDeps,
  opts: BuildRestFacadeOptions
): RestFacadeDeps {
  const acquireRunner = buildAcquireRunner(deps);
  return {
    // Only wired when the caller supplies it (a DB is configured). Absent -> the
    // façade returns an explicit 503 on authed routes ("auth unavailable"),
    // rather than a misleading 401 or an omitted-resolver 500.
    ...(opts.resolveTenant ? { resolveTenant: opts.resolveTenant } : {}),
    ...(opts.authDisabled ? { authDisabled: true } : {}),
    openApiSpec: REST_OPENAPI_SPEC,
    crawl: async (url, { format }) => {
      const html = await deps.fetchHtml(url);
      await deps.registry.recordRequest(deps.tenantId, new URL(url).hostname, "ok").catch(() => {});
      return format === "html" ? { url, html } : { url, markdown: htmlToMarkdown(html) };
    },
    acquire: async (url, { intent }) => {
      const o = await acquireRunner(url, intent === "data" ? { needle: undefined } : {});
      return {
        url,
        ...(o.data !== undefined ? { data: o.data } : {}),
        ...(o.markdown !== undefined ? { markdown: o.markdown } : {}),
        via: o.via,
        costUsd: o.costUsd,
        blocked: o.blocked,
        ...(o.reason ? { reason: o.reason } : {}),
      };
    },
    search: async (query, { provider }) => {
      const p = getSerpProvider(provider ?? "duckduckgo") ?? getSerpProvider("duckduckgo")!;
      const url = p.searchUrl(query);
      const body = await deps.fetchHtml(url);
      return { query, provider: p.id, results: p.parse(body, url) };
    },
  };
}
