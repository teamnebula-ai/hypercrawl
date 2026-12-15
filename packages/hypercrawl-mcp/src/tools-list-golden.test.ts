/**
 * tools/list must not change when start-up work is made lazy (Phase 8 S2). The golden file
 * holds the exact tools/list result of the stdio server at af874bd for every toolset. Each
 * toolset is listed with and without a database URL and the LLM switch, and every case must
 * serialize byte for byte the same as its toolset's golden (neither setting changes the list
 * today). Regenerate only for a deliberate tool change: UPDATE_TOOLS_GOLDEN=1.
 */
import { describe, it, expect, afterAll } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createStdioServer } from "./server.js";

const GOLDEN = fileURLToPath(new URL("./__fixtures__/tools-list-golden.json", import.meta.url));
const UPDATE = process.env.UPDATE_TOOLS_GOLDEN === "1";

const TOOLSETS = ["verbs", "legacy", "all", "crawl"] as const;
const CASES = TOOLSETS.flatMap((toolset) =>
  [false, true].flatMap((db) => [false, true].map((llm) => ({ toolset, db, llm, key: `${toolset}|db=${db ? 1 : 0}|llm=${llm ? 1 : 0}` }))),
);

const SCRUB = /^(HYPERCRAWL_|DATABASE_URL$|APP_DATABASE_URL$|ANTHROPIC_|HERMES_|CURSOR_)/;
const saved = { ...process.env };

function setCaseEnv(c: (typeof CASES)[number]): void {
  for (const k of Object.keys(process.env)) if (SCRUB.test(k)) delete process.env[k];
  // "verbs" is the default: leave the variable unset as a real install does.
  if (c.toolset !== "verbs") process.env.HYPERCRAWL_TOOLSETS = c.toolset;
  if (c.db) process.env.DATABASE_URL = "postgres://golden@127.0.0.1:1/none";
  if (c.llm) process.env.HYPERCRAWL_LLM = "1";
}

async function listTools(): Promise<string> {
  const server = createStdioServer(process.env);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "golden", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const result = await client.listTools();
  await client.close();
  return JSON.stringify(result);
}

const golden: Record<string, unknown> = existsSync(GOLDEN) ? (JSON.parse(readFileSync(GOLDEN, "utf8")) as Record<string, unknown>) : {};
const updated: Record<string, unknown> = {};

afterAll(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  if (UPDATE) writeFileSync(GOLDEN, JSON.stringify(updated, null, 1) + "\n");
});

describe("tools/list golden", () => {
  it("covers every toolset", () => {
    if (UPDATE) return;
    expect(Object.keys(golden).sort()).toEqual([...TOOLSETS].sort());
  });

  for (const c of CASES) {
    it(`is byte-identical for ${c.key}`, async () => {
      setCaseEnv(c);
      const got = await listTools();
      if (UPDATE) {
        if (!c.db && !c.llm) updated[c.toolset] = JSON.parse(got);
        return;
      }
      expect(got).toBe(JSON.stringify(golden[c.toolset]));
    });
  }
});
