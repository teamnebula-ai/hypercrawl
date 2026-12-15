/**
 * Phase 9 C1: headroom under the bench's tool-surface budget. tools/list drops the schema bytes
 * that carry no meaning (draft-07 `$schema` marker, `propertyNames: {type: "string"}`); every
 * tool, parameter, type, enum, bound and description stays.
 */
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./index.js";
import { readFileSync } from "node:fs";
import { GATED } from "../../../bench/metrics.js";

async function list(toolsets: string | undefined) {
  const inert = async () => { throw new Error("inert"); };
  const runTools = new Proxy({ tenantId: () => "t", knownKinds: ["crawl"] } as Record<string, unknown>, {
    get: (target, key) => (typeof key === "string" && key in target ? target[key] : inert),
  });
  const saved = process.env.HYPERCRAWL_TOOLSETS;
  delete process.env.HYPERCRAWL_TOOLSETS;
  try {
    const server = createServer({
      registry: {} as never, tenantId: "t", version: "test", fetchHtml: async () => "",
      runTools: runTools as never, ...(toolsets !== undefined ? { toolsets } : {}),
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "compact", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const { tools } = await client.listTools();
    await Promise.all([client.close(), server.close()]);
    return tools;
  } finally {
    if (saved !== undefined) process.env.HYPERCRAWL_TOOLSETS = saved;
  }
}

describe("tools/list size", () => {
  it("leaves at least 300 bytes under the bench gate's default-list budget", async () => {
    const tools = await list(undefined);
    const bytes = JSON.stringify({ tools }).length;
    const baseline = JSON.parse(readFileSync(new URL("../../../bench/baseline.json", import.meta.url), "utf8")) as {
      suites: Record<string, { metrics: Record<string, number> }>;
    };
    const m = baseline.suites["tool-surface"]!.metrics;
    const tol = GATED.find((x) => x.suite === "tool-surface" && x.key === "defaultListBytes")?.tol ?? 0;
    expect(bytes).toBeLessThanOrEqual(m.defaultListBytes! + tol - 300);
  });

  it("lists no meaningless schema bytes in any toolset", async () => {
    for (const toolset of [undefined, "all", "legacy"]) {
      const text = JSON.stringify(await list(toolset));
      expect(text).not.toContain('"$schema":"http://json-schema.org/draft-07/schema#"');
      expect(text).not.toContain('"propertyNames":{"type":"string"}');
    }
  });
});

describe("compactSchema", () => {
  const load = async () => (await import("./tool-list-compact.js")).compactSchema;

  it("drops only an exact string-key rule and the draft-07 marker", async () => {
    const compactSchema = await load();
    const schema = {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        propertyNames: { type: "string" },
        rec: { type: "object", propertyNames: { type: "string" }, additionalProperties: { type: "string" } },
        pat: { type: "object", propertyNames: { type: "string", pattern: "^a" } },
        d: { type: "object", default: { propertyNames: { type: "string" } } },
      },
      required: ["rec"],
    };
    expect(compactSchema(schema)).toEqual({
      type: "object",
      properties: {
        propertyNames: { type: "string" },
        rec: { type: "object", additionalProperties: { type: "string" } },
        pat: { type: "object", propertyNames: { type: "string", pattern: "^a" } },
        d: { type: "object", default: { propertyNames: { type: "string" } } },
      },
      required: ["rec"],
    });
  });

  it("keeps the draft-07 marker when a keyword reads differently in 2020-12", async () => {
    const compactSchema = await load();
    for (const extra of [
      { definitions: { a: { type: "string" } } },
      { properties: { t: { type: "array", items: [{ type: "string" }] } } },
      { properties: { r: { $ref: "#/definitions/a" } } },
    ]) {
      const out = compactSchema({ $schema: "http://json-schema.org/draft-07/schema#", type: "object", ...extra }) as Record<string, unknown>;
      expect(out.$schema).toBe("http://json-schema.org/draft-07/schema#");
    }
  });
});
