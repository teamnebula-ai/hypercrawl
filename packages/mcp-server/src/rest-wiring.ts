/**
 * rest-wiring — build the REST façade's operations from the server deps, and the
 * OpenAPI document it serves. Keeps createRestFacade decoupled from the engine:
 * crawl/acquire/search here are thin adapters over deps.fetchHtml, the acquire
 * runner, and a SERP provider, each of which resolves the request tenant through
 * deps.tenantId's getter when run inside the façade's tenant context.
 */

import { htmlToMarkdown, getSerpProvider } from "@hypercrawl/core";
import { platformFetch } from "@hypercrawl/platforms";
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
    "/v1/instagram/discover": {
      post: {
        summary: "Instagram profile (and audience candidates) for one reference account",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["referenceUrl"],
                properties: {
                  referenceUrl: { type: "string", format: "uri" },
                  searchTerms: { type: "array", items: { type: "string" } },
                  limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "{ profile, candidates }" },
          "401": { description: "bad API key" },
          "502": { description: "the profile could not be read" },
        },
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


/**
 * Field names the consumer scores on.
 *
 * mapProfile emits followerCount/postCount (singular); EngageMate's scorer
 * reads followersCount/postsCount (plural) and falls back to followers/posts.
 * Passing the record through unmapped is not a type error and not a runtime
 * error — every account simply scores as having zero followers and zero posts,
 * so nothing qualifies and the reason given is "fewer_than_500_followers".
 * Emit both spellings so neither side has to be right.
 */
export function toDiscoveryProfile(fields: Record<string, unknown>): Record<string, unknown> {
  const followers = fields.followerCount;
  const posts = fields.postCount;
  return {
    ...fields,
    ...(typeof followers === "number" ? { followersCount: followers, followers } : {}),
    ...(typeof posts === "number" ? { postsCount: posts, posts } : {}),
  };
}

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
    instagramDiscover: async (referenceUrl, { searchTerms: _searchTerms, limit: _limit }) => {
      // The provider short-circuits to its own browser + residential proxy on
      // purpose: Instagram authwalls the cheap fetch tiers. deps carries the
      // capture seams already wired for the MCP surface, so the façade reuses
      // them rather than standing up a second browser stack.
      const result = await platformFetch(
        { url: referenceUrl, capability: "profile" },
        {
          ...(deps.browserCapture ? { browserCapture: deps.browserCapture } : {}),
          ...(deps.browserCaptureAll ? { browserCaptureAll: deps.browserCaptureAll } : {}),
          ...(deps.browserRenderHtml ? { browserRenderHtml: deps.browserRenderHtml } : {}),
        },
      );
      const record = result?.records?.[0];
      if (!record) {
        // Distinguish "we could not read it" from "it is empty". The caller
        // treats a non-200 as a discovery failure and says so, rather than
        // analysing a blank profile and producing a confident wrong answer.
        throw new Error(`instagram profile unavailable for ${referenceUrl}`);
      }
      // Candidates need a full scored profile each (followers, posts,
      // biography, recent engagement), which means one browser page load per
      // candidate through a paid proxy. The provider also exposes no Instagram
      // SEARCH capability, only profile and posts. Returning [] is honest and
      // lets the caller proceed: an empty candidate list is handled, a wrong
      // one is not.
      return {
        profile: toDiscoveryProfile((record.fields ?? {}) as Record<string, unknown>),
        candidates: [],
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
