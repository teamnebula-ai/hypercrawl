#!/usr/bin/env tsx
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { fetchRenderedHtml } from "@hypercrawl/core";
import { openDb, Registry } from "@hypercrawl/registry";
import { loadConfig } from "@hypercrawl/shared";
import { createServer } from "@hypercrawl/mcp-server";
import { crawlCmd, doctor, importCmd, toolsCmd } from "./commands.js";

const VERSION = "0.1.0";

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      format: { type: "string", default: "markdown" },
      domain: { type: "string" },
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
    case "serve": {
      const cfg = loadConfig();
      const registry = new Registry(openDb(cfg.dbPath));
      const server = createServer({ fetchHtml: (u) => fetchRenderedHtml(u), registry, version: VERSION });
      await server.connect(new StdioServerTransport());
      return;
    }
    default:
      console.log(
        [
          "hypercrawl <command>",
          "  doctor                      env/health check",
          "  crawl <url> [--format ..]   fetch + markdown (or html)",
          "  tools [--domain d]          list registry tools",
          "  import <registry.db>        import a legacy registry",
          "  serve                       run the MCP server over stdio",
        ].join("\n"),
      );
  }
}

main().catch((err) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exitCode = 1;
});
