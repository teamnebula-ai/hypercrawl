/**
 * hypercrawl-mcp bin — `npx -y hypercrawl-mcp`.
 *
 * Launches the HyperCrawl MCP server over stdio so any MCP client (Claude Code,
 * Claude Desktop, etc.) can drive the autonomous browser agent + crawl/extract/
 * generate tools. The shebang is injected by tsup at build time.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createStdioServer, enginesStatusOffThread, llmStartupNotice, VERSION, type EngineStatus } from "./server.js";

/** One-line install fix per engine, surfaced when its Chromium is missing. */
const ENGINE_FIX: Record<string, string> = {
  playwright: "npx playwright install chromium",
  puppeteer: "npx puppeteer browsers install chrome",
};

/**
 * Browser-driven tools (agent, crawl, generate, extract) require a Chromium for
 * the engine they run on. The default engine is Playwright; Puppeteer is opt-in
 * (backend: "puppeteer"). Warn — but still start — so non-browser tools work and
 * the user gets the one-line fix for whichever engine isn't installed.
 */
function warnMissingEngines(engines: EngineStatus[]): void {
  for (const e of engines) {
    if (e.installed) continue;
    // Playwright is the default path — phrase its warning as the original did so the
    // common case reads identically; Puppeteer's is the opt-in escalation engine.
    const which = e.engine === "playwright" ? "Chromium (Playwright)" : "Chromium (Puppeteer, opt-in backend)";
    console.error(
      `hypercrawl-mcp: ${which} is not installed — ` +
        (e.engine === "playwright"
          ? "browser tools (agent, crawl, …) will fail.\n"
          : 'jobs requesting backend: "puppeteer" will fail.\n') +
        `  Fix once with:  ${ENGINE_FIX[e.engine]}`,
    );
  }
}

async function main(): Promise<void> {
  // The agent and generate tools are opt-in (HYPERCRAWL_LLM=1); say so once when it matters.
  const llmNotice = llmStartupNotice(process.env);
  if (llmNotice) console.error(llmNotice);

  const server = createStdioServer(process.env);
  await server.connect(new StdioServerTransport());
  // Diagnostics go to stderr; stdout is the JSON-RPC channel.
  console.error(`hypercrawl-mcp ${VERSION} ready (stdio).`);
  // The install check loads playwright, so it runs off the main thread after start-up.
  void enginesStatusOffThread().then(warnMissingEngines, () => {});
}

main().catch((err) => {
  console.error("hypercrawl-mcp: fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
