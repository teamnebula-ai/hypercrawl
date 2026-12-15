/**
 * Phase 8 S2, second pass: after the browsers, start-up time under a TypeScript loader is
 * mostly module count. The stdio server answers initialize and tools/list without the HTML,
 * websocket, webhook, cron and markdown libraries (loaded with the first call that needs
 * them), and loads drizzle-orm through its CommonJS build: its ES build is ~250 modules
 * whose package-scope lookups each re-read a very large exports map (~200 ms).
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

const DEFERRED = [
  "node_modules/cheerio/",
  "node_modules/parse5/",
  "node_modules/htmlparser2/",
  "node_modules/undici/",
  "node_modules/ws/",
  "node_modules/turndown/",
  "node_modules/@mixmark-io/domino/",
  "node_modules/cron-parser/",
  "node_modules/marked/",
];

async function loadsAfterToolsList(): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "hc-startup-deps-"));
  const out = join(dir, "loads.txt");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^(HYPERCRAWL_|DATABASE_URL$|APP_DATABASE_URL$|ANTHROPIC_)/.test(k)) continue;
    env[k] = v;
  }
  env.LOADS_OUT = out;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "--import", RECORDER, ENTRY],
    cwd: ROOT,
    env,
    stderr: "ignore",
  });
  const client = new Client({ name: "startup-lazy-deps", version: "0.0.0" });
  try {
    await client.connect(transport);
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    return existsSync(out) ? readFileSync(out, "utf8").split("\n").filter(Boolean) : [];
  } finally {
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("stdio server start-up (libraries)", () => {
  it("answers initialize and tools/list without HTML, socket, webhook, cron or markdown libraries", async () => {
    const loads = await loadsAfterToolsList();
    expect(loads.some((u) => u.includes("packages/mcp-server/src/index.ts"))).toBe(true);
    const early = loads.filter((u) => DEFERRED.some((d) => u.includes(d)));
    expect([...new Set(early.map((u) => DEFERRED.find((d) => u.includes(d))))]).toEqual([]);
  }, 60_000);

  it("loads drizzle-orm's CommonJS build, not its ES modules", async () => {
    const loads = await loadsAfterToolsList();
    const drizzle = loads.filter((u) => u.includes("node_modules/drizzle-orm/"));
    expect(drizzle.length).toBeGreaterThan(0);
    expect(drizzle.filter((u) => !/\.cjs$/.test(u))).toEqual([]);
  }, 60_000);
});
