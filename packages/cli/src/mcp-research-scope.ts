import { routeToolCall } from "@hypercrawl/mcp-server";

/** Exact MCP operations for scoped keys; public generation requires its own write permission. */
const researchTools = new Map([
  ["hypercrawl_generate_public", { permission: "generate_public", args: new Set(["url"]) }],
  ["hypercrawl_tools", { permission: "generate_public", args: new Set(["domain"]) }],
  ["hypercrawl_crawl_public", { permission: "crawl", args: new Set(["url"]) }],
  ["hypercrawl_crawl_site", { permission: "crawl", args: new Set([
    "url", "maxPages", "maxDepth", "sameOrigin", "includePaths", "excludePaths",
    "respectRobots", "concurrency", "backend", "headless", "fetchMode",
    "intent", "previousHashes", "track",
  ]) }],
  ["hypercrawl_search", { permission: "search", args: new Set([
    "query", "context", "provider", "maxResults", "maxAttempts", "scrape", "backend", "headless",
  ]) }],
]);

/** Verb arguments that only select the route (read mode/public, data action/public, ...). */
const ROUTE_KEYS = new Set(["action", "mode", "public"]);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Runs on every request, before the MCP server is constructed. Full MCP keys
 * bypass this subset at the auth gate. All other tools, methods, batches, and
 * newly added arguments fail closed until their permission semantics are reviewed.
 * Tool schemas still validate argument types and required fields after admission.
 */
export function permitsResearchRequest(permissions: string[], method: string | undefined, body: unknown): boolean {
  if (method !== "POST" || !record(body) || body.jsonrpc !== "2.0") return false;
  if (!["crawl", "search", "generate_public"].some((permission) => permissions.includes(permission))) return false;
  switch (body.method) {
    case "initialize":
    case "notifications/initialized":
    case "ping":
    case "tools/list":
      return true;
    case "tools/call": {
      if (!record(body.params) || typeof body.params.name !== "string") return false;
      const raw = body.params.arguments ?? {};
      if (!record(raw) || body.params.arguments === null) return false;
      let name = body.params.name;
      let args: Record<string, unknown> = raw;
      let tool = researchTools.get(name);
      if (!tool) {
        // A verb (facade) is admitted per routed tool: the routed call must be a
        // research operation, and every argument the caller sent must be one that
        // operation allows (or a route selector), so nothing is silently dropped.
        const route = routeToolCall(name, raw);
        if (!route || !("tool" in route)) return false;
        tool = researchTools.get(route.tool);
        if (!tool) return false;
        const allowed = tool.args;
        if (Object.keys(raw).some((key) => !allowed.has(key) && !ROUTE_KEYS.has(key))) return false;
        name = route.tool;
        args = route.args;
      }
      if (!permissions.includes(tool.permission)) return false;
      if (Object.keys(args).some((key) => !tool.args.has(key))) return false;
      // data intent enters the acquisition/agent ladder; tracking writes a
      // persistent baseline. Neither is included in read-only site research.
      if (name === "hypercrawl_crawl_site") {
        if (args.intent !== undefined && args.intent !== "markdown") return false;
        if (args.track !== undefined && args.track !== false) return false;
      }
      // Capturing search-result pages also requires the page-read permission.
      if (name === "hypercrawl_search" && args.scrape === true && !permissions.includes("crawl")) return false;
      return true;
    }
    default:
      return false;
  }
}
