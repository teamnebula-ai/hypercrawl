#!/usr/bin/env tsx
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { fetchRenderedHtml } from "@hypercrawl/core";
import { openDb, Registry } from "@hypercrawl/registry";
import { loadConfig } from "@hypercrawl/shared";
import { createAnthropicClient, generateTemplate, type LlmClient } from "@hypercrawl/toolgen";
import { createServer } from "@hypercrawl/mcp-server";
import { CookieSchema, startBridgeServer, type Cookie } from "@hypercrawl/bridge";
import { buildServeOptions, cookiesSyncCmd, crawlCmd, doctor, extractCmd, generateCmd, importCmd, toolsCmd } from "./commands.js";

const VERSION = "0.2.0";

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      format: { type: "string", default: "markdown" },
      domain: { type: "string" },
      tool: { type: "string" },
      transport: { type: "string" },
      "http-port": { type: "string" },
      "http-host": { type: "string" },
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
      const serveOpts = buildServeOptions(process.env, {
        transport: values.transport === "http" ? "http" : undefined,
        httpHost: values["http-host"],
        httpPort: values["http-port"] ? Number(values["http-port"]) : undefined,
      });
      if (serveOpts.transport === "http") {
        const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
        const http = await import("node:http");
        const httpServer = http.createServer((req, res) => {
          let body = "";
          req.on("data", (chunk) => { body += chunk; });
          req.on("end", async () => {
            let parsed: unknown;
            try { parsed = body ? JSON.parse(body) : undefined; } catch { parsed = undefined; }
            // Stateless: a fresh transport per request (SDK enforces single-use).
            const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
            try {
              await server.connect(transport);
              await transport.handleRequest(req, res, parsed);
              res.on("close", () => { void transport.close(); });
            } catch (err) {
              if (!res.headersSent) {
                res.statusCode = 500;
                res.setHeader("content-type", "application/json");
              }
              const message = err instanceof Error ? err.message : String(err);
              try {
                res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message }, id: null }));
              } catch { /* res may already be ended */ }
            }
          });
        });
        httpServer.listen(serveOpts.httpPort, serveOpts.httpHost, () => {
          console.error(`hypercrawl HTTP MCP listening on http://${serveOpts.httpHost}:${serveOpts.httpPort}/mcp`);
        });
        return;
      }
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
          "  serve [--transport http|stdio]          run the MCP server (+ bridge); http exposes /mcp",
          "         [--http-port N] [--http-host H]",
        ].join("\n"),
      );
  }
}

main().catch((err) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exitCode = 1;
});
