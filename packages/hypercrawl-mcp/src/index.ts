/**
 * hypercrawl-mcp bin — `npx -y hypercrawl-mcp`.
 *
 * Launches the HyperCrawl MCP server over stdio so any MCP client (Claude Code,
 * Claude Desktop, etc.) can drive the autonomous browser agent + crawl/extract/
 * generate tools. The shebang is injected by tsup at build time.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createStdioServer, enginesStatus, VERSION } from "./server.js";

/** One-line install fix per engine, surfaced when its Chromium is missing. */
const ENGINE_FIX: Record<string, string> = {
  playwright: "npx playwright install chromium",
  puppeteer: "npx puppeteer browsers install chrome",
};

async function main(): Promise<void> {
  // Browser-driven tools (agent, crawl, generate, extract) require a Chromium for
  // the engine they run on. The default engine is Playwright; Puppeteer is opt-in
  // (backend: "puppeteer"). Warn — but still start — so non-browser tools work and
  // the user gets the one-line fix for whichever engine isn't installed.
  const engines = enginesStatus();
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
  // A Hermes-configured install has no Anthropic key on purpose, and warning
  // about a missing one told it to fix something that was not broken. Warn only
  // when NO model of any kind is reachable.
  const hermesConfigured =
    (process.env.HYPERCRAWL_LLM_PROVIDER === "hermes" ||
      process.env.HYPERCRAWL_LLM_PROVIDER === "auto") &&
    Boolean(process.env.HERMES_LLM_URL);
  const cursorConfigured = process.env.HYPERCRAWL_LLM_PROVIDER === "cursor";
  if (!process.env.ANTHROPIC_API_KEY && !hermesConfigured && !cursorConfigured) {
    console.error(
      "hypercrawl-mcp: no model configured — the agent and generate tools need " +
        "ANTHROPIC_API_KEY, HYPERCRAWL_LLM_PROVIDER=hermes with HERMES_LLM_URL, or " +
        "HYPERCRAWL_LLM_PROVIDER=cursor with HYPERCRAWL_CURSOR_BIN and CURSOR_API_KEY.",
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
