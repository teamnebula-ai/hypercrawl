import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { htmlToMarkdown, runExtractTool } from "@hypercrawl/core";
import type { Registry } from "@hypercrawl/registry";
import type { Template } from "@hypercrawl/shared";
import type { Cookie } from "@hypercrawl/bridge";

export interface ServerDeps {
  fetchHtml: (url: string) => Promise<string>;
  registry: Registry;
  version: string;
  generate?: (input: { url: string; html: string }) => Promise<Template>;
  getCookies?: (domain: string) => Promise<Cookie[]>;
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

  server.registerTool(
    "hypercrawl_generate",
    {
      description: "Generate reusable scraping tools for a URL's site using the configured LLM, and save them to the registry.",
      inputSchema: { url: z.string().url() },
    },
    async ({ url }) => {
      if (!deps.generate) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "Tool generation is not configured (set ANTHROPIC_API_KEY and pass a `generate` dep).",
            },
          ],
        };
      }
      const html = await deps.fetchHtml(url);
      const template = await deps.generate({ url, html });
      deps.registry.upsert(template);
      const names = template.tools.map((t) => t.name).join(", ");
      return {
        content: [
          {
            type: "text" as const,
            text: `Generated ${template.tools.length} tools for ${template.domain}: ${names || "(none)"}.`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "hypercrawl_cookie_sync",
    {
      description: "Pull fresh cookies for a domain from the connected Collector browser (via the WS bridge).",
      inputSchema: { domain: z.string().min(1) },
    },
    async ({ domain }) => {
      if (!deps.getCookies) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "Cookie bridge not configured. Run `hypercrawl serve` and load the Collector extension.",
            },
          ],
        };
      }
      const cookies = await deps.getCookies(domain);
      const names = cookies.map((c) => c.name).join(", ");
      return {
        content: [
          {
            type: "text" as const,
            text: `Synced ${cookies.length} cookies for ${domain}: ${names || "(none)"}.`,
          },
        ],
      };
    },
  );

  return server;
}
