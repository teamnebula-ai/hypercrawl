/**
 * Phase 8 S2: the stdio server answers initialize and tools/list without loading the code
 * only browser work or the LLM tools need. Those load on first use instead.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const ENTRY = fileURLToPath(new URL("./index.ts", import.meta.url));
const RECORDER = fileURLToPath(new URL("./__fixtures__/record-loads.mjs", import.meta.url));

/** Packages that must not be loaded before a tool that needs them runs. */
const DEFERRED = [
  "node_modules/playwright/",
  "node_modules/playwright-core/",
  "node_modules/puppeteer/",
  "node_modules/puppeteer-core/",
  "node_modules/puppeteer-extra/",
  "node_modules/puppeteer-extra-plugin-stealth/",
  "node_modules/@anthropic-ai/sdk/",
  "packages/agent/src/",
  "packages/toolgen/src/",
];

async function loadsAfterToolsList(toolset: string | undefined): Promise<{ loads: string[]; tools: number }> {
  const dir = mkdtempSync(join(tmpdir(), "hc-startup-"));
  const out = join(dir, "loads.txt");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^(HYPERCRAWL_|DATABASE_URL$|APP_DATABASE_URL$|ANTHROPIC_)/.test(k)) continue;
    env[k] = v;
  }
  if (toolset) env.HYPERCRAWL_TOOLSETS = toolset;
  env.LOADS_OUT = out;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "--import", RECORDER, ENTRY],
    cwd: ROOT,
    env,
    stderr: "ignore",
  });
  const client = new Client({ name: "startup-lazy", version: "0.0.0" });
  try {
    await client.connect(transport);
    const list = await client.listTools();
    const loads = existsSync(out) ? readFileSync(out, "utf8").split("\n").filter(Boolean) : [];
    return { loads, tools: list.tools.length };
  } finally {
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("stdio server start-up", () => {
  for (const toolset of [undefined, "all"]) {
    it(`answers initialize and tools/list (${toolset ?? "verbs"}) without loading browser or LLM code`, async () => {
      const { loads, tools } = await loadsAfterToolsList(toolset);
      expect(tools).toBeGreaterThan(0);
      // The recorder works: the server's own modules are seen.
      expect(loads.some((u) => u.includes("packages/mcp-server/src/index.ts"))).toBe(true);
      const early = loads.filter((u) => DEFERRED.some((d) => u.includes(d)));
      expect([...new Set(early.map((u) => DEFERRED.find((d) => u.includes(d))))]).toEqual([]);
    }, 60_000);
  }
});
