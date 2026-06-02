/**
 * hypercrawl-mcp bin — `npx -y hypercrawl-mcp`.
 *
 * Launches the HyperCrawl MCP server over stdio so any MCP client (Claude Code,
 * Claude Desktop, etc.) can drive the autonomous browser agent + crawl/extract/
 * generate tools. The shebang is injected by tsup at build time.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createStdioServer, chromiumStatus, VERSION } from "./server.js";

async function main(): Promise<void> {
  // Browser-driven tools (agent, crawl, generate, extract) require Chromium.
  // Warn — but still start — so non-browser tools work and the user gets a fix.
  if (!chromiumStatus().installed) {
    console.error(
      "hypercrawl-mcp: Chromium is not installed — browser tools (agent, crawl, …) will fail.\n" +
        "  Fix once with:  npx playwright install chromium",
    );
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error(
      "hypercrawl-mcp: ANTHROPIC_API_KEY is not set — the agent and generate tools need it.",
    );
  }

  const server = createStdioServer(process.env);
  await server.connect(new StdioServerTransport());
  // Diagnostics go to stderr; stdout is the JSON-RPC channel.
  console.error(`hypercrawl-mcp ${VERSION} ready (stdio).`);
}

main().catch((err) => {
  console.error("hypercrawl-mcp: fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
