import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { htmlToMarkdown, runExtractTool, withDrivablePage, type CrawlAction } from "@hypercrawl/core";
import {
  ALL_TOOL_TYPES,
  createAnthropicAgentModel,
  createGuard,
  createPlaywrightDriver,
  isToolType,
  runAgent as runAgentReal,
  type AgentRunConfig,
  type AgentResult,
  type ToolType,
} from "@hypercrawl/agent";
import type { Registry } from "@hypercrawl/registry";
import type { Template } from "@hypercrawl/shared";
import type { Cookie } from "@hypercrawl/bridge";

export interface FetchOpts {
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
  actions?: CrawlAction[];
}

export interface ServerDeps {
  fetchHtml: (url: string, opts?: FetchOpts) => Promise<string>;
  registry: Registry;
  version: string;
  generate?: (input: { url: string; html: string }) => Promise<Template>;
  getCookies?: (domain: string) => Promise<Cookie[]>;
  /**
   * Run the autonomous browse-AND-act agent. Injectable for tests (a fake avoids
   * any network/browser); when omitted, a real model + Playwright driver + guard
   * are constructed and a chromium page is launched + torn down per call.
   */
  runAgent?: (config: AgentRunConfig) => Promise<AgentResult>;
}

export { buildServerDeps, type BuildServerDepsOptions } from "./deps.js";

/**
 * Default production runAgent: construct the real Anthropic model + Playwright
 * driver + guard, launch a session-less chromium page, drive it, then tear down.
 */
async function defaultRunAgent(config: AgentRunConfig): Promise<AgentResult> {
  const model = createAnthropicAgentModel({ apiKey: process.env.ANTHROPIC_API_KEY });
  const guard = createGuard(config.guard);
  const drivable = await withDrivablePage({ storageState: config.storageState });
  try {
    const driver = createPlaywrightDriver(drivable.page);
    return await runAgentReal(config, { model, driver, guard });
  } finally {
    await drivable.close();
  }
}

// zod mirror of core's CrawlAction, so MCP callers can drive SPA/search portals.
const actionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("click"), selector: z.string(), timeoutMs: z.number().optional() }),
  z.object({ type: z.literal("fill"), selector: z.string(), value: z.string(), timeoutMs: z.number().optional() }),
  z.object({ type: z.literal("waitForSelector"), selector: z.string(), timeoutMs: z.number().optional() }),
  z.object({ type: z.literal("waitForTimeout"), ms: z.number() }),
]);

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
      description:
        "Fetch a URL (rendered) and return LLM-ready markdown. For SPA/search portals, " +
        "pass waitUntil='networkidle' and actions (click/fill/wait) to drive the page before capture.",
      inputSchema: {
        url: z.string().url(),
        format: z.enum(["markdown", "html"]).optional(),
        waitUntil: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
        actions: z.array(actionSchema).optional(),
      },
    },
    async ({ url, format, waitUntil, actions }) => {
      const html = await deps.fetchHtml(url, { waitUntil, actions: actions as CrawlAction[] | undefined });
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

  server.registerTool(
    "hypercrawl_agent",
    {
      description:
        "Autonomous browse-AND-act agent: given a goal + start URL, an LLM drives a live " +
        "browser (read_page/click/type/navigate) under an allowlist + budget guard until it " +
        "finishes. Returns the structured result (data, finalUrl, finalMarkdown, transcript, " +
        "stoppedReason). Pass `schema` to constrain the final `data` (one corrective retry).",
      inputSchema: {
        url: z.string().url(),
        goal: z.string().min(1),
        schema: z.record(z.unknown()).optional(),
        allowDomains: z.array(z.string()).optional(),
        allowActions: z.array(z.string()).optional(),
        maxSteps: z.number().optional(),
        maxUsd: z.number().optional(),
      },
    },
    async ({ url, goal, schema, allowDomains, allowActions, maxSteps, maxUsd }) => {
      let host: string;
      try {
        host = new URL(url).hostname.replace(/^www\./, "");
      } catch {
        return { isError: true, content: [{ type: "text" as const, text: `Invalid url: ${url}` }] };
      }
      let actions: ToolType[];
      if (allowActions && allowActions.length > 0) {
        const bad = allowActions.filter((a) => !isToolType(a));
        if (bad.length) {
          return { isError: true, content: [{ type: "text" as const, text: `Unknown allowActions: ${bad.join(", ")}` }] };
        }
        actions = allowActions.filter(isToolType);
      } else {
        actions = [...ALL_TOOL_TYPES];
      }
      const config: AgentRunConfig = {
        goal,
        startUrl: url,
        guard: {
          allowDomains: allowDomains && allowDomains.length > 0 ? allowDomains : [host],
          allowActions: actions,
          maxSteps: maxSteps ?? 25,
          maxUsd: maxUsd ?? 1.0,
          timeoutMs: 300000,
        },
        ...(schema ? { schema } : {}),
      };
      const run = deps.runAgent ?? defaultRunAgent;
      const result = await run(config);
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    },
  );

  return server;
}
