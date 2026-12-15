import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Registry } from "@hypercrawl/registry";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "@hypercrawl/registry/test-helpers";
import { createStdioServer, chromiumStatus, VERSION } from "./server.js";

// createStdioServer is exercised against a real registry (Postgres/testcontainers);
// skip where no container runtime is reachable. VERSION/chromiumStatus are pure.
const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let registry: Registry;

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["local"]);
    registry = new Registry(env.db);
  }, 180_000);

  afterAll(async () => {
    await stopRegistryTestDb(env);
  });
}

async function connect(serverEnv: Record<string, string | undefined>, deps: Record<string, unknown>) {
  const server = createStdioServer(serverEnv, { deps });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

describe.skipIf(!RUN)("createStdioServer", () => {
  it("exposes the 8 verbs by default and every legacy tool under legacy", async () => {
    const saved = process.env.HYPERCRAWL_TOOLSETS;
    try {
      process.env.HYPERCRAWL_TOOLSETS = "";
      const verbs = (await (await connect({}, { registry, fetchHtml: async () => "" })).listTools()).tools.map((t) => t.name);
      // The stdio server wires no run store, so the runs verb (all its targets are run tools)
      // is not listed; `hypercrawl serve` with runs enabled lists all 8.
      expect(verbs.sort()).toEqual([
        "hypercrawl_act", "hypercrawl_data", "hypercrawl_find", "hypercrawl_linkedin_read", "hypercrawl_read",
        "hypercrawl_session", "hypercrawl_status", "hypercrawl_watch",
      ]);
      process.env.HYPERCRAWL_TOOLSETS = "legacy";
      const legacy = (await (await connect({}, { registry, fetchHtml: async () => "" })).listTools()).tools.map((t) => t.name);
      expect(legacy).toEqual(
        expect.arrayContaining([
          "hypercrawl_status",
          "hypercrawl_crawl",
          "hypercrawl_tools",
          "hypercrawl_extract",
          "hypercrawl_generate",
          "hypercrawl_cookie_sync",
          "hypercrawl_agent",
        ]),
      );
    } finally {
      if (saved === undefined) delete process.env.HYPERCRAWL_TOOLSETS;
      else process.env.HYPERCRAWL_TOOLSETS = saved;
    }
  });

  it("hypercrawl_status reports the package VERSION", async () => {
    const client = await connect({}, { registry, fetchHtml: async () => "" });
    const res = await client.callTool({ name: "hypercrawl_status", arguments: {} });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    expect(text).toContain(VERSION);
  });

  it("routes the injected runAgent through hypercrawl_act action=agent (no real browser)", async () => {
    const fakeResult = { data: { ok: true }, transcript: [], finalUrl: "https://x.test", finalMarkdown: "", stoppedReason: "finished", steps: 1, usdSpent: 0 };
    const client = await connect(
      {},
      { registry, fetchHtml: async () => "", runAgent: async () => fakeResult },
    );
    const res = await client.callTool({
      name: "hypercrawl_act",
      arguments: { action: "agent", url: "https://x.test", goal: "do the thing" },
    });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    expect(text).toContain("finished");
  });
});

describe("VERSION", () => {
  it("matches package.json version (no drift)", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(VERSION).toBe(pkg.version);
  });
});

describe("chromiumStatus", () => {
  it("returns an installed flag and a path string", () => {
    const status = chromiumStatus();
    expect(typeof status.installed).toBe("boolean");
    expect(typeof status.path).toBe("string");
  });
});
