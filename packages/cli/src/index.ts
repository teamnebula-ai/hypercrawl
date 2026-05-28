#!/usr/bin/env tsx
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { fetchRenderedHtml } from "@hypercrawl/core";
import { openDb, Registry } from "@hypercrawl/registry";
import { loadConfig } from "@hypercrawl/shared";
import { createAnthropicClient, generateTemplate, type LlmClient } from "@hypercrawl/toolgen";
import { createServer } from "@hypercrawl/mcp-server";
import { CookieSchema, startBridgeServer, type Cookie } from "@hypercrawl/bridge";
import { cookiesSyncCmd, crawlCmd, doctor, extractCmd, generateCmd, importCmd, toolsCmd } from "./commands.js";

const VERSION = "0.2.0";

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      format: { type: "string", default: "markdown" },
      domain: { type: "string" },
      tool: { type: "string" },
    },
  });
  const [cmd, arg] = positionals;

  switch (cmd) {
    case "doctor":
      console.log(await doctor());
      return;
    case "crawl":
      if (!arg) throw new Error("usage: hypercrawl crawl <url> [--format markdown|html]");
      console.log(await crawlCmd(process.env, arg, values.format === "html" ? "html" : "markdown"));
      return;
    case "tools":
      console.log(toolsCmd(process.env, values.domain ?? arg));
      return;
    case "import":
      if (!arg) throw new Error("usage: hypercrawl import <path-to-registry.db>");
      console.log(importCmd(process.env, arg));
      return;
    case "generate":
      if (!arg) throw new Error("usage: hypercrawl generate <url>");
      console.log(await generateCmd(process.env, arg));
      return;
    case "extract":
      if (!arg) throw new Error("usage: hypercrawl extract <url> --domain <d> --tool <t>");
      if (!values.domain) throw new Error("hypercrawl extract: --domain is required");
      if (!values.tool) throw new Error("hypercrawl extract: --tool is required");
      console.log(await extractCmd(process.env, arg, values.domain, values.tool));
      return;
    case "cookies": {
      if (arg !== "sync") throw new Error("usage: hypercrawl cookies sync <domain>");
      const domain = positionals[2];
      if (!domain) throw new Error("usage: hypercrawl cookies sync <domain>");
      console.log(await cookiesSyncCmd(process.env, domain));
      return;
    }
    case "serve": {
      const cfg = loadConfig();
      const registry = new Registry(openDb(cfg.dbPath));
      const llm: LlmClient | undefined = cfg.hasAnthropicKey && process.env.ANTHROPIC_API_KEY
        ? createAnthropicClient(process.env.ANTHROPIC_API_KEY)
        : undefined;
      const bridge = await startBridgeServer({ port: cfg.wsPort, handlers: {} });
      const server = createServer({
        fetchHtml: (u) => fetchRenderedHtml(u),
        registry,
        version: VERSION,
        ...(llm ? { generate: (input) => generateTemplate(input, llm) } : {}),
        getCookies: async (domain: string): Promise<Cookie[]> => {
          const raw = await bridge.callExtension({ type: "cookies.pull", domain });
          return CookieSchema.array().parse(raw);
        },
      });
      await server.connect(new StdioServerTransport());
      return;
    }
    default:
      console.log(
        [
          "hypercrawl <command>",
          "  doctor                                  env/health check",
          "  crawl <url> [--format ..]               fetch + markdown (or html)",
          "  tools [--domain d]                      list registry tools",
          "  import <registry.db>                    import a legacy registry",
          "  generate <url>                          generate tools for a site (requires ANTHROPIC_API_KEY)",
          "  extract <url> --domain <d> --tool <t>   run a generated tool",
          "  cookies sync <domain>                   pull cookies from the Collector extension",
          "  serve                                   run the MCP server + bridge on stdio",
        ].join("\n"),
      );
  }
}

main().catch((err) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exitCode = 1;
});
