import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { htmlToMarkdown, runExtractTool } from "@hypercrawl/core";
import type { Registry } from "@hypercrawl/registry";

export interface ServerDeps {
  fetchHtml: (url: string) => Promise<string>;
  registry: Registry;
  version: string;
}

export function createServer(deps: ServerDeps): McpServer {
  const server = new McpServer({ name: "hypercrawl", version: deps.version });

  server.registerTool(
    "hypercrawl_status",
    { description: "Report HyperCrawl version and registry tool count.", inputSchema: {} },
    async () => {
      const count = deps.registry.listAll().length;
      return { content: [{ type: "text" as const, text: `HyperCrawl ${deps.version} — ${count} site templates in registry.` }] };
    },
  );

  server.registerTool(
    "hypercrawl_crawl",
    {
      description: "Fetch a URL (rendered) and return LLM-ready markdown.",
      inputSchema: { url: z.string().url(), format: z.enum(["markdown", "html"]).optional() },
    },
    async ({ url, format }) => {
      const html = await deps.fetchHtml(url);
      const out = format === "html" ? html : htmlToMarkdown(html);
      deps.registry.recordRequest(new URL(url).hostname, "ok");
      return { content: [{ type: "text" as const, text: out }] };
    },
  );

  server.registerTool(
    "hypercrawl_tools",
    {
      description: "List generated site tools in the registry, optionally filtered by domain.",
      inputSchema: { domain: z.string().optional() },
    },
    async ({ domain }) => {
      const templates = domain ? deps.registry.findByDomain(domain) : deps.registry.listAll();
      const lines = templates.flatMap((t) => t.tools.map((tool) => `${t.domain}  ${tool.name} — ${tool.description}`));
      return { content: [{ type: "text" as const, text: lines.length ? lines.join("\n") : "No tools in registry." }] };
    },
  );

  server.registerTool(
    "hypercrawl_extract",
    {
      description: "Run a generated extract tool against a URL and return matched fields.",
      inputSchema: { url: z.string().url(), domain: z.string(), tool: z.string() },
    },
    async ({ url, domain, tool }) => {
      const templates = deps.registry.findByDomain(domain);
      const def = templates.flatMap((t) => t.tools).find((t) => t.name === tool);
      if (!def) {
        return { isError: true, content: [{ type: "text" as const, text: `Tool ${tool} not found for ${domain}.` }] };
      }
      const html = await deps.fetchHtml(url);
      const result = runExtractTool(def, html);
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    },
  );

  return server;
}
